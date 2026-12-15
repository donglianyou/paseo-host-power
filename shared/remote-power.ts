import type { LanPeer, PowerAction } from "./contracts";
import { waitForTerminalResult, type RemoteTerminalHandle } from "./terminal-result";

export type { RemoteTerminalHandle } from "./terminal-result";

export interface RemoteWorkspaceEntry {
  id: string;
  workspaceDirectory?: string | null;
  projectRootPath?: string | null;
  archivedAt?: string | null;
  archivingAt?: string | null;
}

export interface RemotePaseoClient {
  workspaces: {
    list(options?: { page?: { limit: number } }): Promise<{
      entries: readonly RemoteWorkspaceEntry[];
    }>;
  };
  terminals: {
    create(options: {
      workspaceId: string;
      name?: string;
      command?: string;
      args?: string[];
      size?: { rows: number; cols: number };
    }): Promise<RemoteTerminalHandle>;
  };
}

export const REMOTE_POWER_OK_MARKER = "__PASEO_POWER_OK__";
export const REMOTE_POWER_ERR_MARKER = "__PASEO_POWER_ERR__:";

export function isCloudHostLabel(label: string): boolean {
  return /(?:阿里云|云主机|云服务器|腾讯云|华为云|亚马逊云|谷歌云|轻量应用|美国服务器|香港服务器|日本服务器|新加坡服务器|海外服务器|(?:^|[^a-z])(?:idc|vps|cloud|aliyun|alibaba|aws|ec2|azure|gcp|digitalocean|hetzner|vultr|linode|scaleway|ovh)(?:$|[^a-z])|alibaba\s*cloud)/i.test(
    label,
  );
}

export function remotePowerActions(
  hostLabel: string,
  peer?: LanPeer,
  allowMacShutdown = true,
): PowerAction[] {
  if (
    !peer ||
    peer.platform === "other" ||
    isCloudHostLabel(hostLabel) ||
    isCloudHostLabel(peer.label)
  ) {
    return ["reboot"];
  }
  return peer.platform === "macos" && !allowMacShutdown
    ? ["sleep", "reboot"]
    : ["sleep", "reboot", "shutdown"];
}

const titles = { reboot: "Reboot", shutdown: "Shut down", sleep: "Sleep" } as const;

// The SDK exposes the destination workspace's native path, but no OS field.
// Confirm the Unix kernel on the destination, verify container/cloud/privilege
// constraints before scheduling a detached power command, and print a marker so
// the caller can verify success or report the exact failure reason.
const unixPower = `set -eu
PATH="$PATH:/usr/local/sbin:/usr/sbin:/sbin:/usr/bin:/bin"
export PATH
action=$1
delay=$2
allow_mac_shutdown=$3

fail() {
  printf '%s%s\n' '${REMOTE_POWER_ERR_MARKER}' "$1"
  exec sleep 15
}

schedule_detached() {
  nohup /bin/sh -c 'sleep "$1"; shift; exec "$@"' paseo-power-run "$delay" "$@" </dev/null >/dev/null 2>&1 &
  printf '%s\n' '${REMOTE_POWER_OK_MARKER}'
  exec sleep 15
}

case "$(uname -s)" in
  Darwin)
    if [ "$action" = shutdown ] && [ "$allow_mac_shutdown" != yes ]; then
      fail 'Mac shutdown is disabled in settings'
    fi
    case "$action" in
      sleep)
        schedule_detached /usr/bin/pmset sleepnow
        ;;
      reboot)
        flag=-r
        apple_event='tell application "System Events" to restart'
        ;;
      shutdown)
        flag=-h
        apple_event='tell application "System Events" to shut down'
        ;;
      *)
        fail 'Unsupported power action'
        ;;
    esac
    if [ "$(id -u)" = 0 ]; then
      schedule_detached /sbin/shutdown "$flag" now
    fi
    if command -v sudo >/dev/null 2>&1 && sudo -n -l /sbin/shutdown "$flag" now >/dev/null 2>&1; then
      schedule_detached sudo -n /sbin/shutdown "$flag" now
    fi
    schedule_detached /usr/bin/osascript -e "$apple_event"
    ;;
  Linux)
    if [ -n "\${KUBERNETES_SERVICE_HOST:-}" ] || [ -e /.dockerenv ] || [ -e /run/.containerenv ] || [ -s /run/systemd/container ] ||
       systemd-detect-virt --container --quiet 2>/dev/null ||
       grep -Eq 'docker|kubepods|libpod|lxc' /proc/1/cgroup 2>/dev/null; then
      fail 'Target Paseo daemon is running inside a container and cannot control host power directly; use an SSH host route or cloud provider API instead'
    fi
    if [ "$action" != reboot ]; then
      if grep -Eiq 'amazon ec2|google compute engine|alibaba cloud|tencent cloud|oracle ?cloud|digitalocean|hetzner|vultr|linode|huawei cloud|scaleway|ovhcloud' /sys/class/dmi/id/sys_vendor /sys/class/dmi/id/product_name /sys/class/dmi/id/product_version /sys/class/dmi/id/bios_vendor /sys/class/dmi/id/board_vendor 2>/dev/null ||
         grep -Eiq '^(akamai|aliyun|aws|azure|digitalocean|ec2|gce|google|hetzner|huaweicloud|ibmcloud|linode|nifcloud|oci|oracle|scaleway|tencentcloud|vultr)$' /run/cloud-init/cloud-id 2>/dev/null; then
        fail 'Cloud hosts only support reboot'
      fi
    fi
    case "$action" in
      sleep)
        verb=suspend
        login_method=CanSuspend
        ;;
      reboot)
        verb=reboot
        login_method=CanReboot
        ;;
      shutdown)
        verb=poweroff
        login_method=CanPowerOff
        ;;
      *)
        fail 'Unsupported power action'
        ;;
    esac
    systemctl_bin=$(command -v systemctl 2>/dev/null || true)
    shutdown_bin=$(command -v shutdown 2>/dev/null || true)
    reboot_bin=$(command -v reboot 2>/dev/null || true)
    poweroff_bin=$(command -v poweroff 2>/dev/null || true)

    if [ "$(id -u)" = 0 ]; then
      if [ -n "$systemctl_bin" ] && [ -d /run/systemd/system ]; then
        schedule_detached "$systemctl_bin" --no-ask-password "$verb"
      fi
      if [ "$action" = reboot ] && [ -n "$reboot_bin" ]; then
        schedule_detached "$reboot_bin"
      fi
      if [ "$action" = reboot ] && [ -n "$shutdown_bin" ]; then
        schedule_detached "$shutdown_bin" -r now
      fi
      if [ "$action" = shutdown ] && [ -n "$poweroff_bin" ]; then
        schedule_detached "$poweroff_bin"
      fi
      if [ "$action" = shutdown ] && [ -n "$shutdown_bin" ]; then
        schedule_detached "$shutdown_bin" -h now
      fi
      fail 'No host power command found (systemctl/reboot/shutdown)'
    fi

    if command -v sudo >/dev/null 2>&1; then
      if [ -n "$systemctl_bin" ] && [ -d /run/systemd/system ] && sudo -n -l "$systemctl_bin" "$verb" >/dev/null 2>&1; then
        schedule_detached sudo -n "$systemctl_bin" "$verb"
      fi
      if [ "$action" = reboot ] && [ -n "$reboot_bin" ] && sudo -n -l "$reboot_bin" >/dev/null 2>&1; then
        schedule_detached sudo -n "$reboot_bin"
      fi
      if [ "$action" = reboot ] && [ -n "$shutdown_bin" ] && sudo -n -l "$shutdown_bin" -r now >/dev/null 2>&1; then
        schedule_detached sudo -n "$shutdown_bin" -r now
      fi
      if [ "$action" = shutdown ] && [ -n "$poweroff_bin" ] && sudo -n -l "$poweroff_bin" >/dev/null 2>&1; then
        schedule_detached sudo -n "$poweroff_bin"
      fi
      if [ "$action" = shutdown ] && [ -n "$shutdown_bin" ] && sudo -n -l "$shutdown_bin" -h now >/dev/null 2>&1; then
        schedule_detached sudo -n "$shutdown_bin" -h now
      fi
    fi

    if [ -n "$systemctl_bin" ] && [ -d /run/systemd/system ]; then
      if command -v busctl >/dev/null 2>&1; then
        can_state=$(busctl call org.freedesktop.login1 /org/freedesktop/login1 org.freedesktop.login1.Manager "$login_method" 2>/dev/null || true)
        case "$can_state" in
          *'"yes"'*) ;;
          *) fail 'Current Linux account lacks passwordless power permission (requires root, passwordless sudo, or an SSH host route)' ;;
        esac
      fi
      schedule_detached "$systemctl_bin" --no-ask-password "$verb"
    fi

    fail 'Current Linux account lacks passwordless power permission and systemd was not detected (use an SSH host route or cloud provider API)'
    ;;
  *)
    fail 'Unsupported operating system'
    ;;
esac`;

const windowsPhysicalCheck = [
  "$bios = Get-ItemProperty 'HKLM:\\HARDWARE\\DESCRIPTION\\System\\BIOS' -ErrorAction SilentlyContinue",
  "$hardware = ($bios.SystemManufacturer, $bios.SystemProductName, $bios.BaseBoardManufacturer) -join ' '",
  "if ($hardware -match 'Amazon EC2|Google Compute Engine|Alibaba Cloud|Tencent Cloud|Oracle ?Cloud|DigitalOcean|Hetzner|Vultr|Linode|Huawei Cloud|Scaleway|OVHcloud' -or (Get-Service WindowsAzureGuestAgent -ErrorAction SilentlyContinue)) { Write-Output '__PASEO_POWER_ERR__:Cloud hosts only support reboot'; Start-Sleep -Seconds 15; exit 1 }",
];

function windowsCommand(action: PowerAction, delay: number) {
  const safeDelay = Math.min(30, Math.max(1, Math.floor(delay)));
  if (action === "reboot") {
    const script = [
      "$ErrorActionPreference = 'Stop'",
      `& "$env:SystemRoot\\System32\\shutdown.exe" /r /t ${safeDelay}`,
      `if ($LASTEXITCODE -eq 0) { Write-Output '${REMOTE_POWER_OK_MARKER}'; Start-Sleep -Seconds 15 } else { Write-Output "${REMOTE_POWER_ERR_MARKER}shutdown.exe exited with code $LASTEXITCODE"; Start-Sleep -Seconds 15; exit 1 }`,
    ].join("; ");
    return {
      command: "powershell.exe",
      args: ["-NoProfile", "-NonInteractive", "-Command", script],
    };
  }
  const operation =
    action === "shutdown"
      ? [
          `& "$env:SystemRoot\\System32\\shutdown.exe" /s /t ${safeDelay}`,
          `if ($LASTEXITCODE -eq 0) { Write-Output '${REMOTE_POWER_OK_MARKER}'; Start-Sleep -Seconds 15 } else { Write-Output "${REMOTE_POWER_ERR_MARKER}shutdown.exe exited with code $LASTEXITCODE"; Start-Sleep -Seconds 15; exit 1 }`,
        ].join("; ")
      : [
          `$sleepScript = "Start-Sleep -Seconds ${safeDelay}; Add-Type -AssemblyName System.Windows.Forms; [void][System.Windows.Forms.Application]::SetSuspendState('Suspend', \`$false, \`$false)"`,
          "Start-Process -FilePath 'powershell.exe' -WindowStyle Hidden -ArgumentList @('-NoProfile','-NonInteractive','-Command',$sleepScript)",
          `Write-Output '${REMOTE_POWER_OK_MARKER}'; Start-Sleep -Seconds 15`,
        ].join("; ");
  return {
    command: "powershell.exe",
    args: [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      ["$ErrorActionPreference = 'Stop'", ...windowsPhysicalCheck, operation].join("; "),
    ],
  };
}

export function parseRemotePowerOutput(lines: readonly string[]):
  | { status: "ok" }
  | { status: "error"; message: string }
  | { status: "pending" } {
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    const errIdx = line.indexOf(REMOTE_POWER_ERR_MARKER);
    if (errIdx === 0) {
      const msg = line.slice(errIdx + REMOTE_POWER_ERR_MARKER.length).trim();
      return { status: "error", message: msg || "Remote host rejected the power action" };
    }
    if (line === REMOTE_POWER_OK_MARKER) {
      return { status: "ok" };
    }
  }
  return { status: "pending" };
}

export interface ExecuteRemotePowerOptions {
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
}

export async function executeRemotePower(
  target: RemotePaseoClient,
  host: { serverId: string; label: string },
  peer: LanPeer | undefined,
  action: PowerAction,
  delaySeconds: number,
  allowMacShutdown = true,
  options: ExecuteRemotePowerOptions = {},
): Promise<void> {
  if (peer && peer.serverId !== host.serverId) {
    throw new Error("Device does not match the selected host");
  }
  if (!remotePowerActions(host.label, peer, allowMacShutdown).includes(action)) {
    throw new Error("The selected host does not support this power action");
  }
  if (!Number.isInteger(delaySeconds) || delaySeconds < 1 || delaySeconds > 30) {
    throw new Error("Delay must be between 1 and 30 seconds");
  }
  const { workspace, windows } = await activeWorkspace(target);
  const spec = windows
    ? windowsCommand(action, delaySeconds)
    : {
        command: "/bin/sh",
        args: [
          "-c",
          unixPower,
          "paseo-power",
          action,
          String(delaySeconds),
          allowMacShutdown ? "yes" : "no",
        ],
      };
  const terminal = await target.terminals.create({
    workspaceId: workspace.id,
    name: `Paseo ${titles[action]} · ${host.label}`,
    size: { rows: 24, cols: 1000 },
    ...spec,
  });

  await confirmRemotePower(terminal, titles[action], options);
}

// ES_DISPLAY_REQUIRED resets the display idle timer once. Leave the user's
// lock screen and automatic power policy intact.
const windowsDisplayWake = [
  "$ErrorActionPreference = 'Stop'",
  "try {",
  ...windowsPhysicalCheck,
  `Add-Type -Name Display -Namespace Paseo -MemberDefinition '[System.Runtime.InteropServices.DllImport("kernel32.dll")] public static extern uint SetThreadExecutionState(uint flags);'`,
  "if ([Paseo.Display]::SetThreadExecutionState(2) -eq 0) { throw 'Windows rejected the display wake request' }",
  `Write-Output '${REMOTE_POWER_OK_MARKER}'`,
  `} catch { Write-Output ('${REMOTE_POWER_ERR_MARKER}' + $_.Exception.Message) }`,
  "Start-Sleep -Seconds 15",
].join("\n");

export async function wakeWindowsDisplay(target: RemotePaseoClient): Promise<void> {
  const { workspace, windows } = await activeWorkspace(target);
  if (!windows) throw new Error("Target host is not running Windows");
  const terminal = await target.terminals.create({
    workspaceId: workspace.id,
    name: "Paseo · Wake display",
    command: "powershell.exe",
    args: ["-NoProfile", "-NonInteractive", "-Command", windowsDisplayWake],
    size: { rows: 24, cols: 1000 },
  });
  await confirmRemotePower(terminal, "display wake", { pollTimeoutMs: 10000 });
}

async function confirmRemotePower(
  terminal: RemoteTerminalHandle,
  title: string,
  options: ExecuteRemotePowerOptions,
): Promise<void> {
  const timeoutMs = options.pollTimeoutMs ?? 6000;
  await waitForTerminalResult(terminal, {
    timeoutMs,
    intervalMs: options.pollIntervalMs ?? 200,
    unsupported:
      "Unable to confirm execution on the target host. Check its status before retrying.",
    read(lines) {
      const parsed = parseRemotePowerOutput(lines);
      if (parsed.status === "error") throw new Error(parsed.message);
      return parsed.status === "ok" ? true : undefined;
    },
    unconfirmed(lines, captureError) {
      const snippet =
        captureError ||
        lines
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-3)
          .join(" | ");
      return snippet
        ? `Remote host did not confirm ${title} command (output: ${snippet})`
        : `Remote host did not confirm ${title} command within ${Math.ceil(timeoutMs / 1000)}s (missing permissions or restricted environment)`;
    },
  });
}

export async function activeWorkspace(target: RemotePaseoClient) {
  const { entries } = await target.workspaces.list({ page: { limit: 100 } });
  const available = entries.filter((entry) => entry.id && !entry.archivedAt && !entry.archivingAt);
  const windowsPath = /^(?:[A-Za-z]:[\\/]|\\\\)/;
  if (!available.length) {
    throw new Error("Target host has no active workspace; open a workspace on that host first");
  }
  const workspace = available.find((entry) => {
    const directory = entry.workspaceDirectory || entry.projectRootPath || "";
    return windowsPath.test(directory) || directory.startsWith("/");
  });
  if (!workspace) throw new Error("Unable to determine the target host's filesystem path");
  const windows = windowsPath.test(workspace.workspaceDirectory || workspace.projectRootPath || "");
  return { workspace, windows };
}

// Keep the guard across screen remounts. A lost acknowledgement may still mean
// the target scheduled the command, so leave the delay in force after dispatch.
export class RemotePowerGuard {
  private readonly until = new Map<string, number>();

  async submit(id: string, delay: number, dispatch: () => Promise<void>) {
    const now = Date.now();
    for (const [host, expiry] of this.until) if (expiry <= now) this.until.delete(host);
    if (this.until.has(id))
      throw new Error(
        "Another power request is pending for this host. Check its status before retrying.",
      );
    this.until.set(id, Infinity);
    try {
      await dispatch();
    } finally {
      this.until.set(id, Date.now() + Math.max(15000, delay * 1000));
    }
  }
}
