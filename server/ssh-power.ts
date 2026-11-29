import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  isValidIdentityFile,
  isValidSshTarget,
  isValidSshUser,
  type HostEnvironment,
  type SshConfigCandidate,
  type SshRouteTargetInput,
} from "../shared/contracts";

const execFileAsync = promisify(execFile);

const SSH_REBOOT_OK_PREFIX = "__SSH_REBOOT_OK__:";
const SSH_REBOOT_ERR_PREFIX = "__SSH_REBOOT_ERR__:";

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseSshConfigHosts(content: string): SshConfigCandidate[] {
  const candidates: SshConfigCandidate[] = [];
  const seen = new Set<string>();
  let active: SshConfigCandidate[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const withoutComment = rawLine.replace(/#.*$/, "").trim();
    if (!withoutComment) continue;

    const kvMatch = withoutComment.match(/^([A-Za-z][A-Za-z0-9]*)(?:\s*=\s*|\s+)(.+)$/);
    if (!kvMatch) continue;

    const key = kvMatch[1].toLowerCase();
    const rawValue = kvMatch[2].trim();

    if (key === "match") {
      active = [];
      continue;
    }

    if (key === "host") {
      active = [];
      for (const token of rawValue.split(/\s+/)) {
        const alias = stripWrappingQuotes(token);
        if (
          !alias ||
          alias.includes("*") ||
          alias.includes("?") ||
          alias.startsWith("!") ||
          !isValidSshTarget(alias) ||
          seen.has(alias)
        ) {
          continue;
        }
        seen.add(alias);
        const item: SshConfigCandidate = { alias };
        candidates.push(item);
        active.push(item);
      }
      continue;
    }

    if (active.length === 0) continue;

    if (key === "hostname") {
      const hostName = stripWrappingQuotes(rawValue);
      if (hostName) {
        for (const item of active) {
          if (!item.hostName) item.hostName = hostName;
        }
      }
    } else if (key === "user") {
      const user = stripWrappingQuotes(rawValue);
      if (user && isValidSshUser(user)) {
        for (const item of active) {
          if (!item.user) item.user = user;
        }
      }
    } else if (key === "port") {
      const port = Number.parseInt(stripWrappingQuotes(rawValue), 10);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) {
        for (const item of active) {
          if (!item.port) item.port = port;
        }
      }
    }
  }

  return candidates;
}

export async function discoverSshCandidates(deps?: {
  homedir?: () => string;
  paseoHome?: string;
}): Promise<{
  sshConfigHosts: SshConfigCandidate[];
  suggestedByServerId: Record<string, string>;
}> {
  const home = deps?.homedir?.() ?? os.homedir();
  const paseoHome = deps?.paseoHome ?? (process.env.PASEO_HOME?.trim() || path.join(home, ".paseo"));

  let sshConfigHosts: SshConfigCandidate[] = [];
  try {
    const configContent = await readFile(path.join(home, ".ssh", "config"), "utf8");
    sshConfigHosts = parseSshConfigHosts(configContent);
  } catch {
    // Missing or unreadable ~/.ssh/config is non-fatal.
  }

  const suggestedByServerId: Record<string, string> = {};
  try {
    const routesRaw = await readFile(
      path.join(paseoHome, "plugin-data", "provider-accounts", "codex-source-routes.json"),
      "utf8",
    );
    const parsed = JSON.parse(routesRaw) as Record<string, { sshHost?: unknown }>;
    if (parsed && typeof parsed === "object") {
      for (const [serverId, entry] of Object.entries(parsed)) {
        if (
          entry &&
          typeof entry === "object" &&
          typeof entry.sshHost === "string" &&
          isValidSshTarget(entry.sshHost)
        ) {
          suggestedByServerId[serverId] = entry.sshHost.trim();
        }
      }
    }
  } catch {
    // Optional integration with provider-accounts routes.
  }

  return { sshConfigHosts, suggestedByServerId };
}

export function buildSshBaseArgs(route: SshRouteTargetInput, homeDir = os.homedir()): string[] {
  const sshTarget = route.sshTarget.trim();
  if (!isValidSshTarget(sshTarget)) {
    throw new Error("Invalid SSH host alias or address");
  }
  const user = route.user?.trim() ?? "";
  if (user && !isValidSshUser(user)) {
    throw new Error("Invalid SSH username");
  }
  const identityFile = route.identityFile?.trim() ?? "";
  if (identityFile && !isValidIdentityFile(identityFile)) {
    throw new Error("Invalid SSH private key path");
  }
  if (route.port !== undefined && (!Number.isInteger(route.port) || route.port < 1 || route.port > 65535)) {
    throw new Error("SSH port must be between 1 and 65535");
  }

  const expandedKey =
    identityFile.startsWith("~/")
      ? path.join(homeDir, identityFile.slice(2))
      : identityFile;

  const args: string[] = [
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=8",
    "-o",
    "ServerAliveInterval=5",
    "-o",
    "ServerAliveCountMax=2",
    "-o",
    "StrictHostKeyChecking=accept-new",
  ];
  if (route.port) {
    args.push("-p", String(route.port));
  }
  if (user) {
    args.push("-l", user);
  }
  if (expandedKey) {
    args.push("-i", expandedKey);
  }
  args.push("--", sshTarget);
  return args;
}

export function translateSshError(stderr: string, fallback?: string): string {
  const combined = `${stderr}\n${fallback ?? ""}`.trim();
  if (/banner exchange/i.test(combined)) {
    return "SSH port is open but banner exchange timed out (host may be overloaded, OOM, or sshd stalled)";
  }
  if (/Operation timed out|Connection timed out|timed out/i.test(combined)) {
    return "SSH connection timed out (check host IP/port, firewall rules, or host availability)";
  }
  if (/Connection refused/i.test(combined)) {
    return "SSH connection refused (verify that SSH is listening on the target port)";
  }
  if (/Permission denied/i.test(combined)) {
    return "Passwordless SSH authentication failed (check authorized_keys, username, and identity file)";
  }
  if (/Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED/i.test(combined)) {
    return "SSH host key verification failed (verify the host fingerprint manually in a terminal)";
  }
  if (/Could not resolve hostname/i.test(combined)) {
    return "Could not resolve SSH hostname (check ~/.ssh/config or use an IP address)";
  }
  if (/No route to host|Network is unreachable/i.test(combined)) {
    return "Network unreachable (no route to target SSH host)";
  }
  const firstLine = combined
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  return firstLine || "SSH command failed";
}

const SSH_PROBE_SCRIPT = `PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin:/usr/bin:/bin"
export PATH
hn=$(hostname 2>/dev/null || uname -n 2>/dev/null || echo unknown)
in_container=no
if [ -e /.dockerenv ] || [ -e /run/.containerenv ] || [ -s /run/systemd/container ] ||
   systemd-detect-virt --container --quiet 2>/dev/null ||
   grep -Eq 'docker|kubepods|libpod|lxc' /proc/1/cgroup 2>/dev/null; then
  in_container=yes
fi
is_cloud=no
if grep -Eiq 'amazon ec2|google compute engine|alibaba cloud|tencent cloud|oracle ?cloud|digitalocean|hetzner|vultr|linode|huawei cloud|scaleway|ovhcloud' /sys/class/dmi/id/sys_vendor /sys/class/dmi/id/product_name /sys/class/dmi/id/board_vendor 2>/dev/null ||
   grep -Eiq '^(akamai|aliyun|aws|azure|digitalocean|ec2|gce|google|hetzner|huaweicloud|ibmcloud|linode|nifcloud|oci|oracle|scaleway|tencentcloud|vultr)$' /run/cloud-init/cloud-id 2>/dev/null; then
  is_cloud=yes
fi
can_reboot=no
method=
systemctl_bin=$(command -v systemctl 2>/dev/null || true)
reboot_bin=$(command -v reboot 2>/dev/null || true)
shutdown_bin=$(command -v shutdown 2>/dev/null || true)
if [ "$in_container" = no ]; then
  if [ "$(id -u)" = 0 ]; then
    if [ -n "$systemctl_bin" ] && [ -d /run/systemd/system ]; then
      can_reboot=yes; method="ssh.root.systemctl.reboot"
    elif [ -n "$reboot_bin" ]; then
      can_reboot=yes; method="ssh.root.reboot"
    elif [ -n "$shutdown_bin" ]; then
      can_reboot=yes; method="ssh.root.shutdown.r"
    fi
  elif command -v sudo >/dev/null 2>&1; then
    if [ -n "$systemctl_bin" ] && [ -d /run/systemd/system ] && sudo -n -l "$systemctl_bin" reboot >/dev/null 2>&1; then
      can_reboot=yes; method="ssh.sudo.systemctl.reboot"
    elif [ -n "$reboot_bin" ] && sudo -n -l "$reboot_bin" >/dev/null 2>&1; then
      can_reboot=yes; method="ssh.sudo.reboot"
    elif [ -n "$shutdown_bin" ] && sudo -n -l "$shutdown_bin" -r now >/dev/null 2>&1; then
      can_reboot=yes; method="ssh.sudo.shutdown.r"
    fi
  fi
fi
printf 'HOSTNAME=%s\nIN_CONTAINER=%s\nIS_CLOUD=%s\nCAN_REBOOT=%s\nREBOOT_METHOD=%s\n' "$hn" "$in_container" "$is_cloud" "$can_reboot" "$method"`;

const SSH_REBOOT_SCRIPT = `set -eu
PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin:/usr/bin:/bin"
export PATH
delay=$1
fail() {
  printf '%s%s\n' '${SSH_REBOOT_ERR_PREFIX}' "$1"
  exit 1
}
if [ -e /.dockerenv ] || [ -e /run/.containerenv ] || [ -s /run/systemd/container ] ||
   systemd-detect-virt --container --quiet 2>/dev/null ||
   grep -Eq 'docker|kubepods|libpod|lxc' /proc/1/cgroup 2>/dev/null; then
  fail 'SSH target is inside a container and cannot reboot the host; specify the host SSH address instead'
fi
schedule() {
  method=$1
  shift
  nohup /bin/sh -c 'sleep "$1"; shift; exec "$@"' paseo-ssh-reboot "$delay" "$@" </dev/null >/dev/null 2>&1 &
  printf '%s%s\n' '${SSH_REBOOT_OK_PREFIX}' "$method"
  exit 0
}
systemctl_bin=$(command -v systemctl 2>/dev/null || true)
reboot_bin=$(command -v reboot 2>/dev/null || true)
shutdown_bin=$(command -v shutdown 2>/dev/null || true)
if [ "$(id -u)" = 0 ]; then
  if [ -n "$systemctl_bin" ] && [ -d /run/systemd/system ]; then
    schedule "ssh.root.systemctl.reboot" "$systemctl_bin" --no-ask-password reboot
  fi
  if [ -n "$reboot_bin" ]; then
    schedule "ssh.root.reboot" "$reboot_bin"
  fi
  if [ -n "$shutdown_bin" ]; then
    schedule "ssh.root.shutdown.r" "$shutdown_bin" -r now
  fi
  fail 'No reboot command (systemctl/reboot/shutdown) found on target host'
fi
if command -v sudo >/dev/null 2>&1; then
  if [ -n "$systemctl_bin" ] && [ -d /run/systemd/system ] && sudo -n -l "$systemctl_bin" reboot >/dev/null 2>&1; then
    schedule "ssh.sudo.systemctl.reboot" sudo -n "$systemctl_bin" reboot
  fi
  if [ -n "$reboot_bin" ] && sudo -n -l "$reboot_bin" >/dev/null 2>&1; then
    schedule "ssh.sudo.reboot" sudo -n "$reboot_bin"
  fi
  if [ -n "$shutdown_bin" ] && sudo -n -l "$shutdown_bin" -r now >/dev/null 2>&1; then
    schedule "ssh.sudo.shutdown.r" sudo -n "$shutdown_bin" -r now
  fi
fi
fail 'SSH user does not have root or passwordless sudo reboot permissions'`;

export interface SshProbeResult {
  ok: boolean;
  reachable: boolean;
  hostname?: string;
  inContainer: boolean;
  environment: HostEnvironment;
  canReboot: boolean;
  rebootMethod?: string;
  error?: string;
}

export interface SshRebootResult {
  status: "scheduled" | "deduplicated";
  delaySeconds: number;
  method: string;
  message: string;
}

export type RunSshCommandFn = (
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string }>;

async function defaultRunSshCommand(
  args: string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execFileAsync("ssh", args, {
    timeout: timeoutMs,
    maxBuffer: 256 * 1024,
    windowsHide: true,
  });
  return { stdout, stderr };
}

export function parseSshProbeOutput(stdout: string): SshProbeResult {
  const values = new Map<string, string>();
  for (const line of stdout.split(/\r?\n/)) {
    const idx = line.indexOf("=");
    if (idx <= 0) continue;
    values.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim());
  }
  const hostname = values.get("HOSTNAME") || undefined;
  const inContainer = values.get("IN_CONTAINER") === "yes";
  const isCloud = values.get("IS_CLOUD") === "yes";
  const canReboot = !inContainer && values.get("CAN_REBOOT") === "yes";
  const rebootMethod = values.get("REBOOT_METHOD") || undefined;
  const environment: HostEnvironment = inContainer ? "container" : isCloud ? "cloud" : "physical";

  let error: string | undefined;
  if (inContainer) {
    error = "SSH connected into a container rather than the host; cannot reboot host";
  } else if (!canReboot) {
    error = "SSH is reachable, but the user lacks root or passwordless sudo reboot permissions";
  }

  return {
    ok: canReboot,
    reachable: true,
    ...(hostname ? { hostname } : {}),
    inContainer,
    environment,
    canReboot,
    ...(rebootMethod ? { rebootMethod } : {}),
    ...(error ? { error } : {}),
  };
}

export class SshPowerService {
  private readonly completedRequests = new Map<
    string,
    { expiresAt: number; result: SshRebootResult }
  >();
  private readonly cooldownByServer = new Map<string, number>();
  private readonly inFlightServers = new Set<string>();

  constructor(
    private readonly deps: {
      runSsh?: RunSshCommandFn;
      now?: () => number;
      cooldownMs?: number;
      homedir?: () => string;
    } = {},
  ) {}

  async testRoute(input: SshRouteTargetInput): Promise<SshProbeResult> {
    const baseArgs = buildSshBaseArgs(input, this.deps.homedir?.() ?? os.homedir());
    const runSsh = this.deps.runSsh ?? defaultRunSshCommand;
    try {
      const { stdout } = await runSsh([...baseArgs, "/bin/sh", "-c", SSH_PROBE_SCRIPT], 12_000);
      return parseSshProbeOutput(stdout);
    } catch (error) {
      const errObj = error as { stderr?: string; message?: string; killed?: boolean; signal?: string };
      const stderr = typeof errObj.stderr === "string" ? errObj.stderr : "";
      const fallback = errObj.killed ? "Connection timed out" : errObj.message;
      return {
        ok: false,
        reachable: false,
        inContainer: false,
        environment: "cloud",
        canReboot: false,
        error: translateSshError(stderr, fallback),
      };
    }
  }

  async executeReboot(input: SshRouteTargetInput & {
    serverId: string;
    label: string;
    delaySeconds: number;
    confirmed: boolean;
    requestId: string;
  }): Promise<SshRebootResult> {
    if (!input.confirmed) {
      throw new Error("Confirmation is required before rebooting");
    }
    const safeDelay = Math.min(30, Math.max(1, Math.floor(input.delaySeconds)));
    const now = (this.deps.now ?? Date.now)();
    for (const [id, entry] of this.completedRequests) {
      if (entry.expiresAt <= now) this.completedRequests.delete(id);
    }
    const existing = this.completedRequests.get(input.requestId);
    if (existing) {
      return { ...existing.result, status: "deduplicated" };
    }
    if (this.inFlightServers.has(input.serverId)) {
      throw new Error(`A reboot command for "${input.label}" is already in progress`);
    }
    const cooldownUntil = this.cooldownByServer.get(input.serverId) ?? 0;
    if (cooldownUntil > now) {
      const remain = Math.ceil((cooldownUntil - now) / 1000);
      throw new Error(`Reboot for "${input.label}" is in cooldown; retry in ${remain}s`);
    }

    const baseArgs = buildSshBaseArgs(input, this.deps.homedir?.() ?? os.homedir());
    const runSsh = this.deps.runSsh ?? defaultRunSshCommand;

    this.inFlightServers.add(input.serverId);
    try {
      const { stdout, stderr } = await runSsh(
        [...baseArgs, "/bin/sh", "-c", SSH_REBOOT_SCRIPT, "paseo-ssh-reboot", String(safeDelay)],
        15_000,
      );
      const combined = `${stdout}\n${stderr}`;
      const errMatch = combined
        .split(/\r?\n/)
        .find((line) => line.includes(SSH_REBOOT_ERR_PREFIX));
      if (errMatch) {
        const msg = errMatch
          .slice(errMatch.indexOf(SSH_REBOOT_ERR_PREFIX) + SSH_REBOOT_ERR_PREFIX.length)
          .trim();
        throw new Error(msg || "SSH host rejected the reboot request");
      }
      const okLine = combined
        .split(/\r?\n/)
        .find((line) => line.includes(SSH_REBOOT_OK_PREFIX));
      if (!okLine) {
        throw new Error(translateSshError(stderr, "Host did not confirm the reboot command"));
      }
      const method =
        okLine.slice(okLine.indexOf(SSH_REBOOT_OK_PREFIX) + SSH_REBOOT_OK_PREFIX.length).trim() ||
        "ssh.reboot";
      const result: SshRebootResult = {
        status: "scheduled",
        delaySeconds: safeDelay,
        method,
        message: `Scheduled reboot of "${input.label}" in ${safeDelay}s via SSH (${input.sshTarget.trim()})`,
      };
      this.cooldownByServer.set(input.serverId, now + (this.deps.cooldownMs ?? 15_000));
      this.completedRequests.set(input.requestId, {
        expiresAt: now + 10 * 60_000,
        result,
      });
      return result;
    } catch (error) {
      if (error instanceof Error && !("stderr" in error) && !("code" in error)) {
        throw error;
      }
      const errObj = error as { stdout?: string; stderr?: string; message?: string; killed?: boolean };
      const out = `${errObj.stdout ?? ""}\n${errObj.stderr ?? ""}`;
      const errLine = out.split(/\r?\n/).find((line) => line.includes(SSH_REBOOT_ERR_PREFIX));
      if (errLine) {
        const msg = errLine
          .slice(errLine.indexOf(SSH_REBOOT_ERR_PREFIX) + SSH_REBOOT_ERR_PREFIX.length)
          .trim();
        throw new Error(msg || "SSH host rejected the reboot request");
      }
      const fallback = errObj.killed ? "Connection timed out" : errObj.message;
      throw new Error(translateSshError(errObj.stderr ?? "", fallback));
    } finally {
      this.inFlightServers.delete(input.serverId);
    }
  }
}
