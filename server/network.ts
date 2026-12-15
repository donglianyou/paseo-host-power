import { execFile } from "node:child_process";
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import { promisify } from "node:util";
import {
  computeBroadcastAddress,
  isValidIpv4,
  normalizeMacAddress,
  sameSubnet,
  type NetworkInterfaceInfo,
} from "../shared/contracts";

const execFileAsync = promisify(execFile);

const VIRTUAL_NAME_PATTERNS = [
  /vethernet/i,
  /hyper-v/i,
  /wsl/i,
  /docker/i,
  /vmware/i,
  /virtualbox/i,
  /vbox/i,
  /bluestacks/i,
  /tailscale/i,
  /zerotier/i,
  /wireguard/i,
  /utun/i,
  /awdl/i,
  /llw/i,
  /bridge/i,
  /^lo\d*(?:\s|$)/i,
  /loopback/i,
  /tap/i,
  /tun/i,
  /npcap/i,
  /mihomo/i,
  /clash/i,
  /sing-box/i,
];

const WIFI_NAME_PATTERNS = [/wi-?fi/i, /wlan/i, /wireless/i, /airport/i, /无线/];
const WIRED_NAME_PATTERNS = [/ethernet/i, /以太网/i, /lan/i, /usb.*lan/i, /thunderbolt ethernet/i];

async function readMacHardwarePortMap(): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (process.platform !== "darwin") return map;
  try {
    const { stdout } = await execFileAsync(
      "/usr/sbin/networksetup",
      ["-listallhardwareports"],
      { timeout: 3000, maxBuffer: 256 * 1024 },
    );
    let currentPort = "";
    for (const rawLine of stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("Hardware Port:")) {
        currentPort = line.slice("Hardware Port:".length).trim();
      } else if (line.startsWith("Device:") && currentPort) {
        const dev = line.slice("Device:".length).trim();
        if (dev) map.set(dev, currentPort);
        currentPort = "";
      }
    }
  } catch {
    // Best-effort classification only.
  }
  return map;
}

export function classifyInterfaceKind(
  name: string,
  hardwareLabel?: string,
): NetworkInterfaceInfo["kind"] {
  const combined = `${name} ${hardwareLabel ?? ""}`;
  if (VIRTUAL_NAME_PATTERNS.some((re) => re.test(combined))) return "virtual";
  if (WIFI_NAME_PATTERNS.some((re) => re.test(combined))) return "wifi";
  if (WIRED_NAME_PATTERNS.some((re) => re.test(combined))) return "wired";
  return "unknown";
}

function isLinkLocalIpv4(ip: string): boolean {
  return ip.startsWith("169.254.") || ip.startsWith("127.");
}

function usableInterfaceMac(address: string): string | null {
  const mac = normalizeMacAddress(address);
  return mac === "00:00:00:00:00:00" || mac === "02:00:00:00:00:00" ? null : mac;
}

export function parseMacIfconfigAddress(stdout: string): string | null {
  const address = stdout.match(/^\s*ether\s+(\S+)/m)?.[1];
  return address ? usableInterfaceMac(address) : null;
}

async function readMacInterfaceAddress(name: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("/sbin/ifconfig", [name], {
      timeout: 3000,
      maxBuffer: 128 * 1024,
    });
    return parseMacIfconfigAddress(stdout);
  } catch {
    return null;
  }
}

export async function discoverLocalInterfaces(): Promise<NetworkInterfaceInfo[]> {
  const macLabels = await readMacHardwarePortMap();
  const raw = os.networkInterfaces();
  const result: NetworkInterfaceInfo[] = [];

  for (const [name, entries] of Object.entries(raw)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (String(entry.family) !== "IPv4" || entry.internal) continue;
      if (isLinkLocalIpv4(entry.address)) continue;
      // macOS can mask the MAC from Node while ifconfig still reports the address on the wire.
      const mac =
        usableInterfaceMac(entry.mac) ??
        (process.platform === "darwin" ? await readMacInterfaceAddress(name) : null);
      if (!mac) continue;
      const broadcast = computeBroadcastAddress(entry.address, entry.netmask) ?? "255.255.255.255";
      const hardwareLabel = macLabels.get(name);
      const kind = classifyInterfaceKind(name, hardwareLabel);
      result.push({
        name,
        ...(hardwareLabel ? { hardwareLabel } : {}),
        kind,
        ip: entry.address,
        netmask: entry.netmask,
        broadcast,
        mac,
      });
    }
  }

  const priority: Record<NetworkInterfaceInfo["kind"], number> = {
    wired: 0,
    unknown: 1,
    wifi: 2,
    virtual: 3,
  };
  result.sort((a, b) => priority[a.kind] - priority[b.kind] || a.name.localeCompare(b.name));
  return result;
}

export function pickRecommendedInterface(
  interfaces: readonly NetworkInterfaceInfo[],
): NetworkInterfaceInfo | null {
  const nonVirtual = interfaces.filter((iface) => iface.kind !== "virtual");
  return nonVirtual[0] ?? interfaces[0] ?? null;
}

export function buildMagicPacket(mac: string): Buffer {
  const normalized = normalizeMacAddress(mac);
  if (!normalized) {
    throw new Error("Invalid MAC address format");
  }
  const macBytes = Buffer.from(
    normalized.split(":").map((hex) => Number.parseInt(hex, 16)),
  );
  const packet = Buffer.alloc(6 + 16 * 6);
  packet.fill(0xff, 0, 6);
  for (let i = 0; i < 16; i += 1) {
    macBytes.copy(packet, 6 + i * 6);
  }
  return packet;
}

function sendUdpOnce(
  packet: Buffer,
  targetIp: string,
  port: number,
  bindAddress?: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
    let finished = false;
    const done = (err?: Error) => {
      if (finished) return;
      finished = true;
      try {
        socket.close();
      } catch {
        // Ignore double close.
      }
      if (err) reject(err);
      else resolve();
    };
    socket.once("error", (err) => done(err));
    socket.bind(0, bindAddress, () => {
      try {
        socket.setBroadcast(true);
      } catch {
        // Some virtual interfaces ignore setBroadcast; still try sending.
      }
      socket.send(packet, 0, packet.length, port, targetIp, (err) => {
        done(err ?? undefined);
      });
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface SendWolOptions {
  mac: string;
  broadcast?: string;
  ip?: string;
  port?: number;
  count?: number;
  intervalMs?: number;
}

export interface SendWolResult {
  ok: true;
  mac: string;
  packetsSent: number;
  targets: string[];
  boundInterfaces: string[];
  message: string;
}

export async function sendWakeOnLan(options: SendWolOptions): Promise<SendWolResult> {
  const normalizedMac = normalizeMacAddress(options.mac);
  if (!normalizedMac) {
    throw new Error("Invalid MAC address format (e.g. AA:BB:CC:DD:EE:FF)");
  }
  const port = options.port ?? 9;
  const count = Math.min(6, Math.max(1, options.count ?? 3));
  const intervalMs = options.intervalMs ?? 150;
  const packet = buildMagicPacket(normalizedMac);

  const localInterfaces = await discoverLocalInterfaces();
  const physicalInterfaces = localInterfaces.filter((iface) => iface.kind !== "virtual");
  const candidateInterfaces = physicalInterfaces.length > 0 ? physicalInterfaces : localInterfaces;

  const targetIp = options.ip?.trim() ?? "";
  const explicitBroadcast = options.broadcast?.trim() ?? "";
  if (explicitBroadcast && !isValidIpv4(explicitBroadcast)) {
    throw new Error(`Invalid broadcast address: ${explicitBroadcast}`);
  }
  if (targetIp && !isValidIpv4(targetIp)) {
    throw new Error(`Invalid target IPv4 address: ${targetIp}`);
  }

  // Build (bindAddress, targetAddress) pairs so multi-homed Windows/macOS machines
  // reliably emit packets on the real physical LAN interface instead of virtual adapters.
  const deliveries: Array<{ bind?: string; label: string; dest: string }> = [];
  const seenKey = new Set<string>();
  const addDelivery = (dest: string, bind?: string, label = "default") => {
    const key = `${bind ?? "any"}->${dest}`;
    if (seenKey.has(key)) return;
    seenKey.add(key);
    deliveries.push({ bind, label, dest });
  };

  for (const iface of candidateInterfaces) {
    const matchesTargetSubnet =
      (targetIp && sameSubnet(iface.ip, targetIp, iface.netmask)) ||
      (explicitBroadcast && sameSubnet(iface.ip, explicitBroadcast, iface.netmask));

    if (explicitBroadcast && matchesTargetSubnet) {
      addDelivery(explicitBroadcast, iface.ip, `${iface.name} (${iface.ip})`);
    }
    addDelivery(iface.broadcast, iface.ip, `${iface.name} (${iface.ip})`);
    if (targetIp && sameSubnet(iface.ip, targetIp, iface.netmask)) {
      addDelivery(targetIp, iface.ip, `${iface.name} (${iface.ip})`);
    }
    addDelivery("255.255.255.255", iface.ip, `${iface.name} (${iface.ip})`);
  }

  // Also include explicit broadcast / global broadcast via OS default route as fallback.
  if (explicitBroadcast) addDelivery(explicitBroadcast, undefined, "default");
  if (targetIp) addDelivery(targetIp, undefined, "default");
  addDelivery("255.255.255.255", undefined, "default");

  let packetsSent = 0;
  const succeededTargets = new Set<string>();
  const succeededInterfaces = new Set<string>();
  const errors: string[] = [];

  for (let burst = 0; burst < count; burst += 1) {
    const results = await Promise.allSettled(
      deliveries.map(async (delivery) => {
        await sendUdpOnce(packet, delivery.dest, port, delivery.bind);
        return delivery;
      }),
    );
    for (const res of results) {
      if (res.status === "fulfilled") {
        packetsSent += 1;
        succeededTargets.add(`${res.value.dest}:${port}`);
        succeededInterfaces.add(res.value.label);
      } else {
        errors.push(res.reason instanceof Error ? res.reason.message : String(res.reason));
      }
    }
    if (burst + 1 < count) {
      await sleep(intervalMs);
    }
  }

  if (packetsSent === 0) {
    throw new Error(`Failed to send Wake-on-LAN magic packet: ${errors[0] ?? "no usable LAN interface"}`);
  }

  const targets = [...succeededTargets];
  const boundInterfaces = [...succeededInterfaces];
  return {
    ok: true,
    mac: normalizedMac,
    packetsSent,
    targets,
    boundInterfaces,
    message: `Sent ${packetsSent} WOL packet(s) to ${normalizedMac} (targets: ${targets.slice(0, 3).join(", ")})`,
  };
}

function checkTcpConnect(ip: string, port: number, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.createConnection({ host: ip, port });
    let settled = false;
    const finish = (latency: number | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(latency);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(Date.now() - started));
    socket.once("timeout", () => finish(null));
    socket.once("error", () => finish(null));
  });
}

async function checkPaseoHealth(ip: string, port: number, timeoutMs: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const health = new Promise<boolean>((resolve) => {
    let done = false;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (!ok) req.destroy();
      resolve(ok);
    };
    timer = setTimeout(() => finish(false), timeoutMs);
    const req = http.get({ host: ip, port, path: "/api/health" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("error", () => finish(false));
      res.once("aborted", () => finish(false));
      if (res.statusCode !== 200) return finish(false);
      res.on("data", (chunk) => {
        if (done) return;
        body += chunk;
        if (Buffer.byteLength(body) > 4096) finish(false);
      });
      res.once("end", () => {
        try {
          finish(JSON.parse(body)?.status === "ok");
        } catch {
          finish(false);
        }
      });
    });
    req.on("error", () => finish(false));
  });
  try {
    return await health;
  } finally {
    clearTimeout(timer);
  }
}

export async function probeLanPeer(ip: string, port = 6767, timeoutMs = 1500) {
  const trimmed = ip.trim();
  if (!isValidIpv4(trimmed)) {
    return {
      ip: trimmed,
      port,
      tcpReachable: false,
      healthOk: false,
      latencyMs: null,
      error: "Invalid IPv4 address format",
    };
  }
  const latencyMs = await checkTcpConnect(trimmed, port, timeoutMs);
  if (latencyMs === null) {
    return {
      ip: trimmed,
      port,
      tcpReachable: false,
      healthOk: false,
      latencyMs: null,
      error: `Unable to connect to ${trimmed}:${port} (host may be offline or blocked by firewall)`,
    };
  }
  const healthOk = await checkPaseoHealth(trimmed, port, timeoutMs);
  return {
    ip: trimmed,
    port,
    tcpReachable: true,
    healthOk,
    latencyMs,
  };
}
