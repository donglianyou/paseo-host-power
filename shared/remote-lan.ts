import {
  computeBroadcastAddress,
  isValidIpv4,
  normalizeMacAddress,
  sameSubnet,
  type LanPeer,
  type PlatformKind,
} from "./contracts";
import { isCloudHostLabel, type RemotePaseoClient } from "./remote-power";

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

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function pickOnlineLanRelayHost(
  knownHosts: readonly KnownHostLike[],
  lanPeers: readonly LanPeer[],
  controllerHostId: string,
  targetPeer?: Pick<LanPeer, "serverId" | "ip" | "broadcast">,
): KnownHostLike | null {
  const candidates = knownHosts.filter(
    (entry) =>
      entry.status === "online" &&
      entry.serverId !== controllerHostId &&
      entry.serverId !== targetPeer?.serverId &&
      !isCloudHostLabel(entry.label),
  );
  if (candidates.length === 0) return null;

  const peerByServerId = new Map<string, LanPeer>();
  for (const peer of lanPeers) {
    if (peer.serverId) peerByServerId.set(peer.serverId, peer);
  }

  // Prefer an online registered LAN host sharing the target's broadcast / /24 subnet.
  if (targetPeer?.broadcast || targetPeer?.ip) {
    const sameNet = candidates.find((entry) => {
      const registered = peerByServerId.get(entry.serverId);
      if (!registered) return false;
      if (targetPeer.broadcast && registered.broadcast === targetPeer.broadcast) return true;
      if (targetPeer.ip && registered.ip && sameSubnet(targetPeer.ip, registered.ip, "255.255.255.0")) {
        return true;
      }
      return false;
    });
    if (sameNet) return sameNet;
  }

  const registeredOnline = candidates.find((entry) => peerByServerId.has(entry.serverId));
  return registeredOnline ?? candidates[0] ?? null;
}

async function runRemoteNodeJson<T>(
  target: RemotePaseoClient,
  name: string,
  nodeScript: string,
  args: string[],
  timeoutMs = 10_000,
): Promise<T> {
  const { entries } = await target.workspaces.list({ page: { limit: 10 } });
  const workspace = entries.find(
    (entry) => !("archivedAt" in entry && entry.archivedAt) && !entry.archivingAt,
  );
  if (!workspace) {
    throw new Error("Target host has no active workspace; open a workspace on that host first");
  }
  const directory = workspace.workspaceDirectory || workspace.projectRootPath || "";
  const isWindows = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(directory);
  const terminal = await target.terminals.create({
    workspaceId: workspace.id,
    name,
    command: isWindows ? "node.exe" : "node",
    args: ["-e", nodeScript, "--", ...args],
  });

  const canKill = typeof terminal?.kill === "function";
  const deadline = Date.now() + timeoutMs;
  try {
    if (typeof terminal?.capture !== "function") {
      throw new Error("Remote terminal does not support output capture");
    }
    while (Date.now() <= deadline) {
      const captured = await terminal.capture({ stripAnsi: true });
      const lines = captured.lines ?? [];
      for (const raw of lines) {
        const line = raw.trim();
        const errIdx = line.indexOf(ERR_PREFIX);
        if (errIdx !== -1) {
          throw new Error(line.slice(errIdx + ERR_PREFIX.length).trim() || "Remote LAN operation failed");
        }
        const okIdx = line.indexOf(OK_PREFIX);
        if (okIdx !== -1) {
          const jsonText = line.slice(okIdx + OK_PREFIX.length).trim();
          return JSON.parse(jsonText) as T;
        }
      }
      await waitMs(150);
    }
    throw new Error("Timed out waiting for response from remote LAN host");
  } finally {
    if (canKill) {
      await terminal.kill!().catch(() => {});
    }
  }
}

const INSPECT_SCRIPT = [
  "const os = require('os');",
  "try {",
  "  const ifaces = os.networkInterfaces();",
  "  const list = [];",
  "  for (const [name, addrs] of Object.entries(ifaces)) {",
  "    for (const a of addrs || []) {",
  "      if (a.family !== 'IPv4' || a.internal) continue;",
  "      const mac = String(a.mac || '').toUpperCase();",
  "      if (!mac || mac === '00:00:00:00:00:00') continue;",
  "      const virtualRe = /(?:docker|br-|veth|lo|utun|tun|tap|wg|tailscale|zerotier|vmnet|vbox|hyper-v|wsl|loopback|bridge|awdl|llw)/i;",
  "      const score = virtualRe.test(name) ? 0 : (/^(?:en0|eth0|ethernet|enp|eno)/i.test(name) ? 3 : 2);",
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
  const broadcast =
    computeBroadcastAddress(raw.ip, raw.netmask) ??
    (isValidIpv4(raw.ip) ? `${raw.ip.split(".").slice(0, 3).join(".")}.255` : "192.168.1.255");

  return {
    platform: raw.platform,
    hostname: raw.hostname || host.label,
    mac: normalizedMac,
    ip: isValidIpv4(raw.ip) ? raw.ip : "",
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
  "  const targets = Array.from(new Set([broadcast, '255.255.255.255'].filter((v) => v && v.trim())));",
  "  const bindIps = [];",
  "  for (const [name, addrs] of Object.entries(os.networkInterfaces())) {",
  "    if (/(?:docker|br-|veth|lo|utun|tun|tap|wg|tailscale|vmnet|vbox|wsl)/i.test(name)) continue;",
  "    for (const a of addrs || []) {",
  "      if (a.family === 'IPv4' && !a.internal) bindIps.push(a.address);",
  "    }",
  "  }",
  "  const senders = bindIps.length > 0 ? bindIps : ['0.0.0.0'];",
  "  let packetsSent = 0;",
  "  const used = [];",
  "  for (const bindIp of senders) {",
  "    const sock = dgram.createSocket('udp4');",
  "    try {",
  "      await new Promise((resolve, reject) => {",
  "        sock.once('error', reject);",
  "        sock.bind(0, bindIp === '0.0.0.0' ? undefined : bindIp, () => { sock.setBroadcast(true); resolve(); });",
  "      });",
  "      used.push(bindIp);",
  "      for (const dst of targets) {",
  "        for (let i = 0; i < count; i++) {",
  "          await new Promise((resolve, reject) => sock.send(packet, 0, packet.length, port, dst, (err) => (err ? reject(err) : resolve())));",
  "          packetsSent++;",
  "        }",
  "      }",
  "    } catch {} finally { try { sock.close(); } catch {} }",
  "  }",
  "  if (packetsSent === 0) throw new Error('Failed to send UDP Wake-on-LAN packet from LAN relay host');",
  `  console.log('${OK_PREFIX}' + JSON.stringify({ ok: true, mac: macRaw, packetsSent, targets, boundInterfaces: used }));`,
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
  const broadcast = input.broadcast && isValidIpv4(input.broadcast) ? input.broadcast.trim() : "255.255.255.255";
  const ip = input.ip && isValidIpv4(input.ip) ? input.ip.trim() : "";
  const port = input.port ?? 9;
  const count = input.count ?? 3;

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
  "    const req = http.get({ host: ip, port, path: '/api/health', timeout: timeoutMs }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 300); });",
  "    req.on('timeout', () => { req.destroy(); resolve(false); });",
  "    req.on('error', () => resolve(false));",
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
  return runRemoteNodeJson<RemoteProbeResult>(
    relayTarget,
    `Paseo Probe Relay · ${relayHost.label}`,
    REMOTE_PROBE_SCRIPT,
    [input.ip.trim(), String(input.port), String(input.timeoutMs ?? 1500)],
    10_000,
  );
}
