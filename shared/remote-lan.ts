import {
  computeBroadcastAddress,
  isValidIpv4,
  normalizeMacAddress,
  sameSubnet,
  type LanPeer,
  type PlatformKind,
} from "./contracts";
import { activeWorkspace, isCloudHostLabel, type RemotePaseoClient } from "./remote-power";
import { waitForTerminalResult } from "./terminal-result";

export interface KnownHostLike {
  serverId: string;
  label: string;
  status?: string;
}

export interface RemoteLanHostInfo {
  platform: PlatformKind;
  hostname: string;
  mac: string;
  ip: string;
  broadcast: string;
  ifaceName: string;
}

export interface RemoteWolResult {
  ok: true;
  mac: string;
  packetsSent: number;
  targets: string[];
  boundInterfaces: string[];
  relayHostLabel: string;
}

export interface RemoteProbeResult {
  ip: string;
  port: number;
  tcpReachable: boolean;
  healthOk: boolean;
  latencyMs: number | null;
  error?: string;
}

const OK_PREFIX = "__PASEO_LAN_OK__:";
const ERR_PREFIX = "__PASEO_LAN_ERR__:";

// The relay host is usually a daemon started by launchd/systemd, whose PATH is
// narrower than an interactive shell's. Node can be installed on the machine
// and still be invisible to the spawned terminal; older daemons report that as
// a silent process exit rather than a create error. Also, Paseo disposes a
// terminal's buffer as soon as its process exits, so keep the PTY alive with
// `exec sleep "$hold_sec"` after printing the marker until the caller kills it.
export const POSIX_NODE_WRAPPER = [
  'hold_sec=$1',
  'shift',
  'node_bin=""',
  'if command -v node >/dev/null 2>&1; then node_bin=$(command -v node); fi',
  'if [ -z "$node_bin" ] && [ -n "${PASEO_HOOK_CLI:-}" ]; then',
  '  candidate="$(dirname "$PASEO_HOOK_CLI")/node"',
  '  if [ -x "$candidate" ]; then node_bin=$candidate; fi',
  'fi',
  'if [ -z "$node_bin" ]; then',
  '  for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node "$HOME/.volta/bin/node" "$HOME/.asdf/shims/node" "$HOME/.local/bin/node" "$HOME/.local/share/mise/shims/node"; do',
  '    if [ -x "$candidate" ]; then node_bin=$candidate; break; fi',
  '  done',
  'fi',
  'if [ -z "$node_bin" ]; then',
  '  for candidate in /opt/homebrew/opt/node*/bin/node /usr/local/opt/node*/bin/node "$HOME"/.nvm/versions/node/*/bin/node "$HOME"/.local/share/fnm/node-versions/*/installation/bin/node "$HOME/Library/Application Support/fnm/node-versions/"*/installation/bin/node; do',
  '    if [ -x "$candidate" ]; then node_bin=$candidate; break; fi',
  '  done',
  'fi',
  'if [ -z "$node_bin" ]; then',
  `  printf '%s\\n' '${ERR_PREFIX}Node.js not found on the relay host. Install Node.js or add it to the daemon PATH.'`,
  '  exec sleep "$hold_sec"',
  'fi',
  'script=$1',
  'shift',
  '"$node_bin" -e "$script" -- "$@"',
  'status=$?',
  'if [ "$status" -ne 0 ]; then',
  `  printf '%s%s\\n' '${ERR_PREFIX}' "Relay Node.js script exited with code $status"`,
  'fi',
  'exec sleep "$hold_sec"',
].join("\n");

export function pickOnlineLanRelayHost(
  knownHosts: readonly KnownHostLike[],
  lanPeers: readonly LanPeer[],
  controllerHostId: string,
  targetPeer?: Pick<LanPeer, "serverId" | "ip" | "broadcast">,
): KnownHostLike | null {
  const peers = new Map(
    lanPeers.filter((peer) => peer.serverId).map((peer) => [peer.serverId, peer]),
  );
  const broadcast = targetPeer?.broadcast;
  const directed = broadcast && broadcast !== "255.255.255.255";
  const candidates = knownHosts.filter((host) => {
    const peer = peers.get(host.serverId);
    // A /24 guess must not override explicit, conflicting broadcast domains.
    if (
      directed &&
      peer?.broadcast &&
      peer.broadcast !== "255.255.255.255" &&
      peer.broadcast !== broadcast
    )
      return false;
    return (
      host.status === "online" &&
      host.serverId !== controllerHostId &&
      host.serverId !== targetPeer?.serverId &&
      !isCloudHostLabel(host.label) &&
      (!peer || (!isCloudHostLabel(peer.label) && (!targetPeer?.ip || peer.ip !== targetPeer.ip)))
    );
  });
  const exact =
    directed && candidates.find((host) => peers.get(host.serverId)?.broadcast === broadcast);
  if (exact) return exact;
  const subnet =
    targetPeer?.ip &&
    candidates.find((host) => {
      const ip = peers.get(host.serverId)?.ip;
      return ip && sameSubnet(targetPeer.ip, ip, "255.255.255.0");
    });
  if (subnet) return subnet;
  // Avoid sending LAN traffic through a host known to be on another network.
  if (targetPeer?.ip || directed)
    return candidates.find((host) => !peers.get(host.serverId)?.ip) ?? null;
  return candidates.find((host) => peers.has(host.serverId)) ?? candidates[0] ?? null;
}

async function runRemoteNodeJson<T>(
  target: RemotePaseoClient,
  name: string,
  nodeScript: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<T> {
  const { workspace, windows: isWindows } = await activeWorkspace(target);
  const holdSeconds = Math.max(5, Math.ceil(timeoutMs / 1000) + 5);
  const windowsScript = `${nodeScript}\nsetTimeout(() => {}, ${holdSeconds * 1000});`;
  const terminal = await target.terminals.create({
    workspaceId: workspace.id,
    name,
    // A raw 80-column PTY wraps the marker JSON across rows and makes the
    // response unparseable, so keep the line wide enough for any result.
    size: { rows: 24, cols: 1000 },
    ...(isWindows
      ? { command: "node.exe", args: ["-e", windowsScript, "--", ...args] }
      : {
          command: "/bin/sh",
          args: ["-c", POSIX_NODE_WRAPPER, "paseo-lan", String(holdSeconds), nodeScript, ...args],
        }),
  });

  let malformedError: string | null = null;
  return waitForTerminalResult<T>(terminal, {
    timeoutMs,
    intervalMs: 150,
    unsupported: "Remote terminal does not support output capture",
    read(lines) {
      for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index]!.trim();
        if (line.startsWith(ERR_PREFIX)) {
          throw new Error(line.slice(ERR_PREFIX.length).trim() || "Remote LAN operation failed");
        }
        if (line.startsWith(OK_PREFIX)) {
          const parsed = tryParseMarkerJson<T>(lines, index);
          if (parsed.ok) return parsed.value;
          malformedError = parsed.error;
        }
      }
      return undefined;
    },
    unconfirmed(lines, captureError) {
      if (malformedError) return malformedError;
      const snippet =
        captureError ||
        lines
          .map((line) => line.trim())
          .filter(Boolean)
          .slice(-4)
          .join(" | ")
          .slice(-300);
      return snippet
        ? `Timed out waiting for response from remote LAN host (output: ${snippet})`
        : "Timed out waiting for response from remote LAN host (no output)";
    },
  });
}

function tryParseMarkerJson<T>(
  lines: readonly string[],
  startIndex: number,
): { ok: true; value: T } | { ok: false; error: string } {
  const line = lines[startIndex] ?? "";
  const okIdx = line.indexOf(OK_PREFIX);
  let jsonText = line.slice(okIdx + OK_PREFIX.length).trim();
  // Older daemons start the PTY at 80 columns despite the requested size; if a
  // marker has wrapped anyway, rejoin the following rows until it parses.
  for (let end = startIndex; end < lines.length && end < startIndex + 8; end += 1) {
    try {
      return { ok: true, value: JSON.parse(jsonText) as T };
    } catch {
      const next = lines[end + 1]?.trim();
      if (!next) break;
      jsonText += next;
    }
  }
  return {
    ok: false,
    error: `Remote LAN host returned malformed output: ${line.slice(okIdx).trim().slice(0, 200)}`,
  };
}

const INSPECT_SCRIPT = [
  "const os = require('os');",
  "try {",
  "  const fs = require('node:fs');",
  "  if (process.platform==='linux' && (fs.existsSync('/.dockerenv') || fs.existsSync('/run/.containerenv') || process.env.KUBERNETES_SERVICE_HOST)) throw new Error('Cannot register a container as a LAN device');",
  "  const ifaces = os.networkInterfaces();",
  "  const list = [];",
  "  for (const [name, addrs] of Object.entries(ifaces)) {",
  "    for (const a of addrs || []) {",
  "      if (a.family !== 'IPv4' || a.internal) continue;",
  "      const mac = String(a.mac || '').toUpperCase();",
  "      if (!mac || mac === '00:00:00:00:00:00') continue;",
  "      const virtualRe = /(?:docker|br-|veth|^lo\\d*$|vmware|virtualbox|wireguard|utun|tun|tap|wg|tailscale|zerotier|vmnet|vbox|hyper-v|wsl|loopback|bridge|awdl|llw)/i;",
  "      if (virtualRe.test(name) || a.address.startsWith('169.254.')) continue;",
  "      const score = /^(?:eth|ethernet|enp|eno|ens)/i.test(name) ? 3 : 2;",
  "      list.push({ name, ip: a.address, netmask: a.netmask || '255.255.255.0', mac, score });",
  "    }",
  "  }",
  "  list.sort((a, b) => b.score - a.score);",
  "  const best = list[0];",
  "  if (!best) throw new Error('No non-loopback IPv4 adapter with MAC address found');",
  "  const platform = process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'macos' : process.platform === 'linux' ? 'linux' : 'other';",
  `  console.log('${OK_PREFIX}' + JSON.stringify({ platform, hostname: os.hostname(), mac: best.mac, ip: best.ip, netmask: best.netmask, ifaceName: best.name }));`,
  "} catch (e) {",
  `  console.log('${ERR_PREFIX}' + String(e && e.message || e));`,
  "}",
].join("\n");

export async function inspectRemoteLanHost(
  target: RemotePaseoClient,
  host: { serverId: string; label: string },
): Promise<RemoteLanHostInfo> {
  const raw = await runRemoteNodeJson<{
    platform: PlatformKind;
    hostname: string;
    mac: string;
    ip: string;
    netmask: string;
    ifaceName: string;
  }>(target, `Paseo Inspect LAN · ${host.label}`, INSPECT_SCRIPT, [], 10_000);

  const normalizedMac = normalizeMacAddress(raw.mac);
  if (!normalizedMac) {
    throw new Error("Remote host did not return a valid MAC address");
  }
  const broadcast = computeBroadcastAddress(raw.ip, raw.netmask);
  if (!broadcast || broadcast === raw.ip || normalizedMac === "00:00:00:00:00:00")
    throw new Error("Invalid LAN interface");

  return {
    platform: raw.platform,
    hostname: raw.hostname || host.label,
    mac: normalizedMac,
    ip: raw.ip,
    broadcast,
    ifaceName: raw.ifaceName || "LAN",
  };
}

const REMOTE_WOL_SCRIPT = [
  "const dgram = require('dgram');",
  "const os = require('os');",
  "(async () => {",
  "  const [macRaw, broadcast, ip, portRaw, countRaw] = process.argv.slice(1);",
  "  const hex = String(macRaw || '').replace(/[:-]/g, '');",
  "  if (hex.length !== 12) throw new Error('Invalid MAC address');",
  "  const macBytes = Buffer.from(hex, 'hex');",
  "  const packet = Buffer.alloc(6 + 16 * 6, 0xff);",
  "  for (let i = 0; i < 16; i++) macBytes.copy(packet, 6 + i * 6);",
  "  const port = Number.parseInt(portRaw || '9', 10) || 9;",
  "  const count = Math.min(6, Math.max(1, Number.parseInt(countRaw || '3', 10) || 3));",
  "  const targets = Array.from(new Set([broadcast, ip, '255.255.255.255'].filter((v) => v && v.trim())));",
  "  const bindIps = [];",
  "  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {",
  "    if (/(?:docker|br-|veth|^lo\\d*$|vmware|virtualbox|wireguard|utun|tun|tap|wg|tailscale|zerotier|vmnet|vbox|hyper-v|wsl|loopback|bridge|awdl|llw)/i.test(name)) continue;",
  "    for (const a of addrs || []) {",
  "      if (a.family === 'IPv4' && !a.internal) bindIps.push(a.address);",
  "    }",
  "  }",
  "  const senders = bindIps.length > 0 ? bindIps : ['0.0.0.0'];",
  "  let packetsSent = 0;",
  "  const used = [], delivered = new Set();",
  "  for (const bindIp of senders) {",
  "    const sock = dgram.createSocket('udp4');",
  "    try {",
  "      await new Promise((resolve, reject) => {",
  "        sock.once('error', reject);",
  "        sock.bind(0, bindIp === '0.0.0.0' ? undefined : bindIp, () => { sock.setBroadcast(true); resolve(); });",
  "      });",
  "      let ifaceSent = 0;",
  "      for (const dst of targets) {",
  "        for (let i = 0; i < count; i++) {",
  "          try {",
  "            await new Promise((resolve, reject) => sock.send(packet, 0, packet.length, port, dst, (err) => (err ? reject(err) : resolve())));",
  "            delivered.add(dst); packetsSent++;",
  "            ifaceSent++;",
  "          } catch {}",
  "        }",
  "      }",
  "      if (ifaceSent > 0) used.push(bindIp);",
  "    } catch {} finally { try { sock.close(); } catch {} }",
  "  }",
  "  if (packetsSent === 0) throw new Error('Failed to send UDP Wake-on-LAN packet from LAN relay host');",
  `  console.log('${OK_PREFIX}' + JSON.stringify({ ok: true, mac: macRaw, packetsSent, targets: Array.from(delivered), boundInterfaces: used }));`,
  "})().catch((e) => {",
  `  console.log('${ERR_PREFIX}' + String(e && e.message || e));`,
  "});",
].join("\n");

export async function sendRemoteWolViaHost(
  relayTarget: RemotePaseoClient,
  relayHost: { serverId: string; label: string },
  input: { mac: string; broadcast?: string; ip?: string; port?: number; count?: number },
): Promise<RemoteWolResult> {
  const mac = normalizeMacAddress(input.mac);
  if (!mac) throw new Error("Invalid MAC address format");
  if (input.broadcast && !isValidIpv4(input.broadcast))
    throw new Error("Invalid broadcast address");
  if (input.ip && !isValidIpv4(input.ip)) throw new Error("Invalid IPv4 address");
  const broadcast =
    input.broadcast && isValidIpv4(input.broadcast) ? input.broadcast.trim() : "255.255.255.255";
  const ip = input.ip && isValidIpv4(input.ip) ? input.ip.trim() : "";
  const port = input.port ?? 9;
  const count = input.count ?? 3;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Invalid WOL port");
  if (!Number.isInteger(count) || count < 1 || count > 6)
    throw new Error("Invalid WOL packet count");

  const res = await runRemoteNodeJson<Omit<RemoteWolResult, "relayHostLabel">>(
    relayTarget,
    `Paseo WOL Relay · ${relayHost.label}`,
    REMOTE_WOL_SCRIPT,
    [mac, broadcast, ip, String(port), String(count)],
    10_000,
  );
  return { ...res, relayHostLabel: relayHost.label };
}

const REMOTE_PROBE_SCRIPT = [
  "const http = require('http');",
  "const net = require('net');",
  "(async () => {",
  "  const [ip, portRaw, timeoutRaw] = process.argv.slice(1);",
  "  const port = Number.parseInt(portRaw || '6767', 10) || 6767;",
  "  const timeoutMs = Math.min(5000, Math.max(300, Number.parseInt(timeoutRaw || '1500', 10) || 1500));",
  "  const startedAt = Date.now();",
  "  const tcp = await new Promise((resolve) => {",
  "    let done = false;",
  "    const sock = net.createConnection({ host: ip, port });",
  "    const finish = (ok, error) => { if (done) return; done = true; sock.destroy(); resolve({ ok, error, latencyMs: ok ? Math.max(1, Date.now() - startedAt) : null }); };",
  "    sock.setTimeout(timeoutMs);",
  "    sock.once('connect', () => finish(true));",
  "    sock.once('timeout', () => finish(false, 'Timed out'));",
  "    sock.once('error', (err) => finish(false, err.message));",
  "  });",
  "  if (!tcp.ok) {",
  `    console.log('${OK_PREFIX}' + JSON.stringify({ ip, port, tcpReachable: false, healthOk: false, latencyMs: null, error: tcp.error }));`,
  "    return;",
  "  }",
  "  const healthOk = await new Promise((resolve) => {",
  "    let done = false;",
  "    const finish = (ok) => { if (done) return; done = true; clearTimeout(timer); if (!ok) req.destroy(); resolve(ok); };",
  "    const timer = setTimeout(() => finish(false), timeoutMs);",
  "    const req = http.get({ host: ip, port, path: '/api/health' }, (res) => {",
  "      let body = '';",
  "      res.setEncoding('utf8');",
  "      res.on('error', () => finish(false));",
  "      res.once('aborted', () => finish(false));",
  "      if (res.statusCode !== 200) return finish(false);",
  "      res.on('data', (chunk) => { if (done) return; body += chunk; if (Buffer.byteLength(body) > 4096) finish(false); });",
  "      res.once('end', () => { try { finish(JSON.parse(body)?.status === 'ok'); } catch { finish(false); } });",
  "    });",
  "    req.on('error', () => finish(false));",
  "  });",
  `  console.log('${OK_PREFIX}' + JSON.stringify({ ip, port, tcpReachable: true, healthOk, latencyMs: tcp.latencyMs }));`,
  "})().catch((e) => {",
  `  console.log('${ERR_PREFIX}' + String(e && e.message || e));`,
  "});",
].join("\n");

export async function probeRemotePeerViaHost(
  relayTarget: RemotePaseoClient,
  relayHost: { serverId: string; label: string },
  input: { ip: string; port: number; timeoutMs?: number },
): Promise<RemoteProbeResult> {
  if (!isValidIpv4(input.ip)) {
    throw new Error("Invalid IPv4 address");
  }
  if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
    throw new Error("Invalid probe port");
  const timeoutMs = Math.min(5000, Math.max(300, input.timeoutMs ?? 1500));
  return runRemoteNodeJson<RemoteProbeResult>(
    relayTarget,
    `Paseo Probe Relay · ${relayHost.label}`,
    REMOTE_PROBE_SCRIPT,
    [input.ip.trim(), String(input.port), String(timeoutMs)],
    Math.max(10000, timeoutMs * 2 + 3000),
  );
}
