import { execFile, spawn } from "node:child_process";
import os from "node:os";
import { promisify } from "node:util";
import {
  CLOUD_HOST_REBOOT_ONLY,
  CONTAINER_POWER_BLOCKED,
  type HostEnvironment,
  type LocalPowerInfo,
  type MacPmsetSummary,
  type PlatformKind,
  type PowerAction,
  type ShutdownNoteCode,
} from "../shared/contracts";
import { detectHostEnvironment } from "./host-environment";
import { discoverLocalInterfaces, pickRecommendedInterface } from "./network";

const execFileAsync = promisify(execFile);

export function detectPlatformKind(nodePlatform: string = process.platform): PlatformKind {
  if (nodePlatform === "win32") return "windows";
  if (nodePlatform === "darwin") return "macos";
  if (nodePlatform === "linux") return "linux";
  return "other";
}

export function parseMacPmsetOutput(stdout: string): MacPmsetSummary {
  const readInt = (key: string): number | null => {
    const match = stdout.match(new RegExp(`^\\s*${key}\\s+(-?\\d+)\\b`, "m"));
    return match ? Number.parseInt(match[1], 10) : null;
  };
  return {
    womp: readInt("womp"),
    sleep: readInt("sleep"),
    standby: readInt("standby"),
    tcpkeepalive: readInt("tcpkeepalive"),
    autorestart: readInt("autorestart"),
    hibernatemode: readInt("hibernatemode"),
  };
}

async function readMacPmset(): Promise<MacPmsetSummary | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await execFileAsync("/usr/bin/pmset", ["-g"], {
      timeout: 3000,
      maxBuffer: 128 * 1024,
    });
    return parseMacPmsetOutput(stdout);
  } catch {
    return null;
  }
}

async function hasPasswordlessSudoShutdown(action: PowerAction = "shutdown"): Promise<boolean> {
  if (process.platform !== "darwin" && process.platform !== "linux") return false;
  try {
    const target = process.platform === "darwin" ? "/sbin/shutdown" : "/usr/bin/systemctl";
    const args =
      process.platform === "darwin"
        ? [action === "reboot" ? "-r" : "-h", "now"]
        : [action === "reboot" ? "reboot" : action === "sleep" ? "suspend" : "poweroff"];
    await execFileAsync("sudo", ["-n", "-l", target, ...args], { timeout: 2000 });
    return true;
  } catch {
    return false;
  }
}

export function buildWindowsSleepEncodedCommand(delaySeconds: number): string {
  const safeDelay = Math.min(30, Math.max(1, Math.floor(delaySeconds)));
  const script = [
    `Start-Sleep -Seconds ${safeDelay}`,
    "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class PaseoHostPower { [DllImport(\"powrprof.dll\", SetLastError=true)] [return: MarshalAs(UnmanagedType.Bool)] public static extern bool SetSuspendState(bool hibernate, bool forceCritical, bool disableWakeEvent); }'",
    "[void][PaseoHostPower]::SetSuspendState($false, $false, $false)",
  ].join("; ");
  return Buffer.from(script, "utf16le").toString("base64");
}

export interface PowerSpawnSpec {
  command: string;
  args: string[];
  method: string;
  description: string;
}

export function buildLocalPowerCommand(
  platform: PlatformKind,
  action: PowerAction,
  delaySeconds: number,
  options: { passwordlessSudo?: boolean } = {},
): PowerSpawnSpec {
  const safeDelay = Math.min(30, Math.max(1, Math.floor(delaySeconds)));

  if (platform === "windows") {
    if (action === "sleep") {
      return {
        command: "powershell.exe",
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-WindowStyle",
          "Hidden",
          "-EncodedCommand",
          buildWindowsSleepEncodedCommand(safeDelay),
        ],
        method: "win32.SetSuspendState",
        description: `Windows will enter sleep in ${safeDelay}s`,
      };
    }
    if (action === "reboot") {
      return {
        command: "shutdown.exe",
        args: ["/r", "/t", String(safeDelay), "/c", "Paseo Host Power: Reboot"],
        method: "windows.shutdown.r",
        description: `Windows will reboot in ${safeDelay}s`,
      };
    }
    return {
      command: "shutdown.exe",
      args: ["/s", "/t", String(safeDelay), "/c", "Paseo Host Power: Shut down"],
      method: "windows.shutdown.s",
      description: `Windows will shut down in ${safeDelay}s`,
    };
  }

  if (platform === "macos") {
    if (action === "sleep") {
      return {
        command: "/bin/sh",
        args: ["-c", `sleep ${safeDelay} && /usr/bin/pmset sleepnow`],
        method: "macos.pmset.sleepnow",
        description: `macOS will enter sleep in ${safeDelay}s`,
      };
    }
    if (action === "reboot") {
      const cmd = options.passwordlessSudo
        ? `sleep ${safeDelay} && sudo -n /sbin/shutdown -r now`
        : `sleep ${safeDelay} && /usr/bin/osascript -e 'tell application "System Events" to restart'`;
      return {
        command: "/bin/sh",
        args: ["-c", cmd],
        method: options.passwordlessSudo ? "macos.sudo.shutdown.r" : "macos.osascript.restart",
        description: `macOS will reboot in ${safeDelay}s`,
      };
    }
    const cmd = options.passwordlessSudo
      ? `sleep ${safeDelay} && sudo -n /sbin/shutdown -h now`
      : `sleep ${safeDelay} && /usr/bin/osascript -e 'tell application "System Events" to shut down'`;
    return {
      command: "/bin/sh",
      args: ["-c", cmd],
      method: options.passwordlessSudo ? "macos.sudo.shutdown.h" : "macos.osascript.shutdown",
      description: `macOS will shut down in ${safeDelay}s (note: Macs cannot wake over LAN after shutdown)`,
    };
  }

  if (platform === "linux") {
    if (action === "sleep") {
      return {
        command: "/bin/sh",
        args: [
          "-c",
          `sleep ${safeDelay} && ${options.passwordlessSudo ? "sudo -n " : ""}systemctl suspend`,
        ],
        method: "linux.systemctl.suspend",
        description: `Linux will suspend in ${safeDelay}s`,
      };
    }
    if (action === "reboot") {
      const prefix = options.passwordlessSudo ? "sudo -n " : "";
      return {
        command: "/bin/sh",
        args: ["-c", `sleep ${safeDelay} && ${prefix}systemctl reboot`],
        method: "linux.systemctl.reboot",
        description: `Linux will reboot in ${safeDelay}s`,
      };
    }
    const prefix = options.passwordlessSudo ? "sudo -n " : "";
    return {
      command: "/bin/sh",
      args: ["-c", `sleep ${safeDelay} && ${prefix}systemctl poweroff`],
      method: "linux.systemctl.poweroff",
      description: `Linux will power off in ${safeDelay}s`,
    };
  }

  throw new Error(`Local power control is not supported on platform "${platform}"`);
}

export interface LocalPowerExecutionResult {
  status: "scheduled" | "deduplicated";
  action: PowerAction;
  delaySeconds: number;
  method: string;
  message: string;
}

export type SpawnDetachedFn = (spec: PowerSpawnSpec) => Promise<void>;

export function defaultSpawnDetached(spec: PowerSpawnSpec): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    let settled = false;
    child.once("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
    child.once("spawn", () => {
      if (settled) return;
      settled = true;
      child.unref();
      resolve();
    });
  });
}

export class LocalPowerService {
  private readonly completedRequests = new Map<
    string,
    { expiresAt: number; result: LocalPowerExecutionResult }
  >();
  private cooldownUntil = 0;
  private inFlight = false;
  private environment?: Promise<HostEnvironment>;

  constructor(
    private readonly deps: {
      platform?: PlatformKind;
      spawnDetached?: SpawnDetachedFn;
      now?: () => number;
      cooldownMs?: number;
      checkPasswordlessSudo?: (action?: PowerAction) => Promise<boolean>;
      allowMacShutdown?: () => Promise<boolean>;
    } = {},
  ) {}

  private getEnvironment() {
    this.environment ??= detectHostEnvironment();
    return this.environment;
  }

  async assertAvailable(action?: PowerAction): Promise<void> {
    const environment = await this.getEnvironment();
    if (environment === "container") throw new Error(CONTAINER_POWER_BLOCKED);
    if (environment === "cloud" && action !== "reboot") throw new Error(CLOUD_HOST_REBOOT_ONLY);
  }

  async getLocalInfo(): Promise<LocalPowerInfo> {
    const platform = this.deps.platform ?? detectPlatformKind();
    const environment = await this.getEnvironment();
    const [interfaces, macPmset, passwordlessSudo] =
      environment !== "physical"
        ? [[], null, false]
        : await Promise.all([
            discoverLocalInterfaces(),
            readMacPmset(),
            (this.deps.checkPasswordlessSudo ?? hasPasswordlessSudoShutdown)(),
          ]);
    const canControl =
      environment === "physical" &&
      (platform === "windows" || platform === "macos" || platform === "linux");
    const canWakeFromShutdown = canControl && (platform === "windows" || platform === "linux");
    const recommendedInterface = pickRecommendedInterface(interfaces);
    const hasWired = interfaces.some((iface) => iface.kind === "wired");

    let shutdownNote: string | undefined;
    let shutdownNoteCode: ShutdownNoteCode | undefined;
    if (canControl && platform === "macos") {
      shutdownNoteCode = passwordlessSudo ? "mac_no_wol" : "mac_no_wol_sudo";
      shutdownNote = passwordlessSudo
        ? "Mac hardware does not support Wake-on-LAN after a full shutdown. Prefer Sleep for remote use."
        : "Mac hardware cannot wake over LAN after a full shutdown, and headless reboot/shutdown may require System Events automation or passwordless sudoers. Sleep is recommended for daily remote use.";
    }

    return {
      hostname: os.hostname(),
      environment,
      ...(environment === "container" ? { blockedReason: CONTAINER_POWER_BLOCKED } : {}),
      platform,
      nodePlatform: process.platform,
      arch: os.arch(),
      release: os.release(),
      uptimeSeconds: Math.floor(os.uptime()),
      interfaces,
      recommendedInterface,
      capabilities: {
        sleep: canControl,
        reboot: environment !== "container" && platform !== "other",
        shutdown: canControl,
        wolFromShutdown: canWakeFromShutdown,
        wolFromSleep:
          canWakeFromShutdown ||
          (canControl && platform === "macos" && (macPmset?.womp === 1 || hasWired)),
        ...(shutdownNote ? { shutdownNote } : {}),
        ...(shutdownNoteCode ? { shutdownNoteCode } : {}),
      },
      macPmset,
    };
  }

  async executeLocal(input: {
    action: PowerAction;
    delaySeconds: number;
    confirmed: boolean;
    requestId: string;
  }): Promise<LocalPowerExecutionResult> {
    await this.assertAvailable(input.action);
    if (!input.confirmed) {
      throw new Error("Confirmation is required before executing a power action");
    }
    if (
      !Number.isInteger(input.delaySeconds) ||
      input.delaySeconds < 1 ||
      input.delaySeconds > 30
    ) {
      throw new Error("Delay must be between 1 and 30 seconds");
    }
    const now = (this.deps.now ?? Date.now)();
    for (const [id, entry] of this.completedRequests) {
      if (entry.expiresAt <= now) this.completedRequests.delete(id);
    }
    const existing = this.completedRequests.get(input.requestId);
    if (existing) {
      if (
        existing.result.action !== input.action ||
        existing.result.delaySeconds !== input.delaySeconds
      ) {
        throw new Error("Request ID was already used for a different power command");
      }
      return { ...existing.result, status: "deduplicated" };
    }
    if (this.inFlight) {
      throw new Error("Another power command is already in progress");
    }
    if (this.cooldownUntil > now) {
      const remain = Math.ceil((this.cooldownUntil - now) / 1000);
      throw new Error(`Power commands are in cooldown; retry in ${remain}s`);
    }

    this.inFlight = true;
    try {
      const platform = this.deps.platform ?? detectPlatformKind();
      if (
        platform === "macos" &&
        input.action === "shutdown" &&
        this.deps.allowMacShutdown &&
        !(await this.deps.allowMacShutdown())
      ) {
        throw new Error("Mac shutdown is disabled in settings");
      }
      const passwordlessSudo =
        platform === "linux" || (platform === "macos" && input.action !== "sleep")
          ? await (this.deps.checkPasswordlessSudo ?? hasPasswordlessSudoShutdown)(input.action)
          : false;
      const spec = buildLocalPowerCommand(platform, input.action, input.delaySeconds, {
        passwordlessSudo,
      });
      await (this.deps.spawnDetached ?? defaultSpawnDetached)(spec);

      const result: LocalPowerExecutionResult = {
        status: "scheduled",
        action: input.action,
        delaySeconds: input.delaySeconds,
        method: spec.method,
        message: spec.description,
      };
      this.cooldownUntil =
        (this.deps.now ?? Date.now)() +
        Math.max(input.delaySeconds * 1000, this.deps.cooldownMs ?? 15_000);
      this.completedRequests.set(input.requestId, {
        expiresAt: now + 10 * 60_000,
        result,
      });
      return result;
    } finally {
      this.inFlight = false;
    }
  }
}
