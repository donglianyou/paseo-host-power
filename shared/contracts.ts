import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const PowerActionSchema = z.enum(["sleep", "reboot", "shutdown"]);
export type PowerAction = z.infer<typeof PowerActionSchema>;

export const CLOUD_HOST_REBOOT_ONLY = "Cloud hosts only support reboot.";
export const CONTAINER_POWER_BLOCKED = "Cannot control host power from inside a container.";
export const HostEnvironmentSchema = z.enum(["physical", "cloud", "container"]);
export type HostEnvironment = z.infer<typeof HostEnvironmentSchema>;

export const PlatformKindSchema = z.enum(["windows", "macos", "linux", "other"]);
export type PlatformKind = z.infer<typeof PlatformKindSchema>;

export const WakeModeSchema = z.enum(["shutdown", "sleep"]);
export type WakeMode = z.infer<typeof WakeModeSchema>;

export const ShutdownNoteCodeSchema = z.enum(["mac_no_wol", "mac_no_wol_sudo"]);
export type ShutdownNoteCode = z.infer<typeof ShutdownNoteCodeSchema>;

export const MAC_INPUT_REGEX = /^(?:[0-9A-Fa-f]{2}(?:[:-][0-9A-Fa-f]{2}){5}|[0-9A-Fa-f]{12})$/;

export const IPV4_REGEX =
  /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/;

const SSH_TARGET_REGEX = /^[A-Za-z0-9._:@-]+$/;
const SSH_USER_REGEX = /^[A-Za-z0-9._-]+$/;
const ALIYUN_REGION_REGEX = /^[a-z0-9-]+$/;
const ALIYUN_INSTANCE_ID_REGEX = /^i-[A-Za-z0-9-]+$/;
const ALIYUN_ACCESS_KEY_REGEX = /^[A-Za-z0-9_-]{8,128}$/;

export function isValidSshTarget(raw: string): boolean {
  const cleaned = raw.trim();
  return (
    cleaned.length > 0 &&
    cleaned.length <= 128 &&
    !cleaned.startsWith("-") &&
    SSH_TARGET_REGEX.test(cleaned)
  );
}

export function isValidSshUser(raw: string): boolean {
  const cleaned = raw.trim();
  if (!cleaned) return true;
  return cleaned.length <= 64 && !cleaned.startsWith("-") && SSH_USER_REGEX.test(cleaned);
}

export function isValidIdentityFile(raw: string): boolean {
  const cleaned = raw.trim();
  if (!cleaned) return true;
  return (
    cleaned.length <= 260 &&
    !cleaned.startsWith("-") &&
    !/[\r\n\0]/.test(cleaned)
  );
}

export function isValidAliyunRegionId(raw: string): boolean {
  const cleaned = raw.trim();
  return (
    cleaned.length >= 4 &&
    cleaned.length <= 40 &&
    !cleaned.startsWith("-") &&
    !cleaned.endsWith("-") &&
    ALIYUN_REGION_REGEX.test(cleaned)
  );
}

export function isValidAliyunInstanceId(raw: string): boolean {
  const cleaned = raw.trim();
  if (!cleaned) return true;
  return cleaned.length <= 64 && ALIYUN_INSTANCE_ID_REGEX.test(cleaned);
}

export function isValidAliyunAccessKey(raw: string): boolean {
  const cleaned = raw.trim();
  return ALIYUN_ACCESS_KEY_REGEX.test(cleaned);
}

export function normalizeMacAddress(raw: string): string | null {
  const cleaned = raw.trim();
  if (!MAC_INPUT_REGEX.test(cleaned)) return null;
  const hex = cleaned.replaceAll(/[:-]/g, "").toUpperCase();
  return hex.match(/.{2}/g)?.join(":") ?? null;
}

export function isValidIpv4(raw: string): boolean {
  return IPV4_REGEX.test(raw.trim());
}

export function computeBroadcastAddress(ip: string, netmask: string): string | null {
  if (!isValidIpv4(ip) || !isValidIpv4(netmask)) return null;
  const ipParts = ip.split(".").map((part) => Number.parseInt(part, 10));
  const maskParts = netmask.split(".").map((part) => Number.parseInt(part, 10));
  if (ipParts.length !== 4 || maskParts.length !== 4) return null;
  return ipParts.map((octet, index) => (octet | (~maskParts[index] & 0xff)) & 0xff).join(".");
}

export function sameSubnet(ipA: string, ipB: string, netmask: string): boolean {
  if (!isValidIpv4(ipA) || !isValidIpv4(ipB) || !isValidIpv4(netmask)) return false;
  const a = ipA.split(".").map((part) => Number.parseInt(part, 10));
  const b = ipB.split(".").map((part) => Number.parseInt(part, 10));
  const m = netmask.split(".").map((part) => Number.parseInt(part, 10));
  return a.every((octet, i) => (octet & m[i]) === (b[i] & m[i]));
}

export const LanPeerSchema = z.object({
  id: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1, "Please enter a device name").max(64),
  serverId: z.string().trim().max(64).default(""),
  mac: z
    .string()
    .trim()
    .refine(
      (value) => normalizeMacAddress(value) !== null,
      "Invalid MAC address format (e.g. AA:BB:CC:DD:EE:FF)",
    ),
  ip: z
    .string()
    .trim()
    .refine((value) => value === "" || isValidIpv4(value), "Invalid IPv4 address format")
    .default(""),
  broadcast: z
    .string()
    .trim()
    .refine((value) => value === "" || isValidIpv4(value), "Invalid broadcast address format")
    .default("192.168.1.255"),
  wolPort: z.number().int().min(1).max(65535).default(9),
  paseoPort: z.number().int().min(1).max(65535).default(6767),
  platform: PlatformKindSchema.default("windows"),
  wakeMode: WakeModeSchema.default("shutdown"),
  notes: z.string().max(200).default(""),
});

export type LanPeer = z.infer<typeof LanPeerSchema>;

export const SshHostRouteSchema = z.object({
  serverId: z.string().trim().min(1).max(64),
  sshTarget: z
    .string()
    .trim()
    .refine(isValidSshTarget, "Invalid SSH host alias or address (e.g. my-server or root@203.0.113.10)"),
  port: z.number().int().min(1).max(65535).optional(),
  user: z
    .string()
    .trim()
    .refine(isValidSshUser, "Invalid SSH username")
    .optional(),
  identityFile: z
    .string()
    .trim()
    .refine(isValidIdentityFile, "Invalid SSH private key path")
    .optional(),
  notes: z.string().max(200).default(""),
});

export type SshHostRoute = z.infer<typeof SshHostRouteSchema>;

export const PowerSettingsSchema = z.object({
  peers: z.array(LanPeerSchema).max(32).default([]),
  sshRoutes: z.array(SshHostRouteSchema).max(32).default([]),
  defaultDelaySeconds: z.number().int().min(1).max(30).default(3),
  allowMacShutdown: z.boolean().default(true),
});

export type PowerSettingsValues = z.infer<typeof PowerSettingsSchema>;

export const powerSettings = defineSettings({
  id: "power_peers",
  scope: "host",
  version: 1,
  schema: PowerSettingsSchema,
});

export const NetworkInterfaceInfoSchema = z.object({
  name: z.string(),
  hardwareLabel: z.string().optional(),
  kind: z.enum(["wired", "wifi", "virtual", "unknown"]),
  ip: z.string(),
  netmask: z.string(),
  broadcast: z.string(),
  mac: z.string(),
});

export type NetworkInterfaceInfo = z.infer<typeof NetworkInterfaceInfoSchema>;

export const MacPmsetSummarySchema = z.object({
  womp: z.number().int().nullable(),
  sleep: z.number().int().nullable(),
  standby: z.number().int().nullable(),
  tcpkeepalive: z.number().int().nullable(),
  autorestart: z.number().int().nullable(),
  hibernatemode: z.number().int().nullable(),
});

export type MacPmsetSummary = z.infer<typeof MacPmsetSummarySchema>;

export const LocalPowerInfoSchema = z.object({
  hostname: z.string(),
  environment: HostEnvironmentSchema,
  blockedReason: z.literal(CONTAINER_POWER_BLOCKED).optional(),
  platform: PlatformKindSchema,
  nodePlatform: z.string(),
  arch: z.string(),
  release: z.string(),
  uptimeSeconds: z.number(),
  interfaces: z.array(NetworkInterfaceInfoSchema),
  recommendedInterface: NetworkInterfaceInfoSchema.nullable(),
  capabilities: z.object({
    sleep: z.boolean(),
    reboot: z.boolean(),
    shutdown: z.boolean(),
    wolFromShutdown: z.boolean(),
    wolFromSleep: z.boolean(),
    shutdownNote: z.string().optional(),
    shutdownNoteCode: ShutdownNoteCodeSchema.optional(),
  }),
  macPmset: MacPmsetSummarySchema.nullable(),
});

export type LocalPowerInfo = z.infer<typeof LocalPowerInfoSchema>;

export const SshConfigCandidateSchema = z.object({
  alias: z.string(),
  hostName: z.string().optional(),
  user: z.string().optional(),
  port: z.number().int().optional(),
});

export type SshConfigCandidate = z.infer<typeof SshConfigCandidateSchema>;

export const SshRouteTargetInputSchema = z.object({
  sshTarget: z.string().trim().refine(isValidSshTarget, "Invalid SSH host alias or address"),
  port: z.number().int().min(1).max(65535).optional(),
  user: z.string().trim().refine(isValidSshUser, "Invalid SSH username").optional(),
  identityFile: z
    .string()
    .trim()
    .refine(isValidIdentityFile, "Invalid SSH private key path")
    .optional(),
});

export type SshRouteTargetInput = z.infer<typeof SshRouteTargetInputSchema>;

export const AliyunEcsRouteSummarySchema = z.object({
  serverId: z.string(),
  regionId: z.string(),
  instanceId: z.string(),
  instanceName: z.string().optional(),
  publicIp: z.string().optional(),
  accessKeyIdMasked: z.string(),
  hasSecret: z.boolean(),
  notes: z.string().default(""),
});

export type AliyunEcsRouteSummary = z.infer<typeof AliyunEcsRouteSummarySchema>;

export const AliyunRouteDraftInputSchema = z.object({
  serverId: z.string().trim().min(1).max(64).optional(),
  regionId: z.string().trim().refine(isValidAliyunRegionId, "Invalid Alibaba Cloud region ID (e.g. us-west-1)"),
  instanceId: z
    .string()
    .trim()
    .refine(isValidAliyunInstanceId, "Invalid ECS instance ID format (e.g. i-example123)")
    .optional(),
  publicIp: z
    .string()
    .trim()
    .refine((value) => value === "" || isValidIpv4(value), "Invalid public IPv4 format")
    .optional(),
  accessKeyId: z
    .string()
    .trim()
    .refine((value) => value === "" || isValidAliyunAccessKey(value), "Invalid AccessKey ID format")
    .optional(),
  accessKeySecret: z.string().trim().max(256).optional(),
  notes: z.string().max(200).optional(),
});

export type AliyunRouteDraftInput = z.infer<typeof AliyunRouteDraftInputSchema>;

export const getLocalInfoRpc = defineRpc({
  name: "power.local_info",
  input: z.object({}),
  output: LocalPowerInfoSchema,
});

export const executeLocalPowerRpc = defineRpc({
  name: "power.execute_local",
  input: z.object({
    action: PowerActionSchema,
    delaySeconds: z.number().int().min(1).max(30).default(3),
    confirmed: z.literal(true),
    requestId: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
  }),
  output: z.object({
    status: z.enum(["scheduled", "deduplicated"]),
    action: PowerActionSchema,
    delaySeconds: z.number(),
    method: z.string(),
    message: z.string(),
  }),
});

export const sendWolRpc = defineRpc({
  name: "power.send_wol",
  input: z.object({
    mac: z.string().trim().min(12).max(23),
    broadcast: z.string().trim().optional(),
    ip: z.string().trim().optional(),
    port: z.number().int().min(1).max(65535).default(9),
    count: z.number().int().min(1).max(6).default(3),
    targetLabel: z.string().max(64).optional(),
  }),
  output: z.object({
    ok: z.literal(true),
    mac: z.string(),
    packetsSent: z.number(),
    targets: z.array(z.string()),
    boundInterfaces: z.array(z.string()),
    message: z.string(),
  }),
});

export const probePeerRpc = defineRpc({
  name: "power.probe_peer",
  input: z.object({
    ip: z.string().trim().min(7).max(45),
    port: z.number().int().min(1).max(65535).default(6767),
    timeoutMs: z.number().int().min(300).max(5000).default(1500),
  }),
  output: z.object({
    ip: z.string(),
    port: z.number(),
    tcpReachable: z.boolean(),
    healthOk: z.boolean(),
    latencyMs: z.number().nullable(),
    error: z.string().optional(),
  }),
});

export const listSshCandidatesRpc = defineRpc({
  name: "power.ssh_candidates",
  input: z.object({}),
  output: z.object({
    sshConfigHosts: z.array(SshConfigCandidateSchema),
    suggestedByServerId: z.record(z.string(), z.string()),
  }),
});

export const testSshRouteRpc = defineRpc({
  name: "power.test_ssh_route",
  input: SshRouteTargetInputSchema,
  output: z.object({
    ok: z.boolean(),
    reachable: z.boolean(),
    hostname: z.string().optional(),
    inContainer: z.boolean(),
    environment: HostEnvironmentSchema,
    canReboot: z.boolean(),
    rebootMethod: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const executeSshRebootRpc = defineRpc({
  name: "power.execute_ssh_reboot",
  input: SshRouteTargetInputSchema.extend({
    serverId: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(64),
    delaySeconds: z.number().int().min(1).max(30).default(3),
    confirmed: z.literal(true),
    requestId: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
  }),
  output: z.object({
    status: z.enum(["scheduled", "deduplicated"]),
    delaySeconds: z.number(),
    method: z.string(),
    message: z.string(),
  }),
});

export const listAliyunRoutesRpc = defineRpc({
  name: "power.aliyun_routes_list",
  input: z.object({}),
  output: z.object({
    routes: z.array(AliyunEcsRouteSummarySchema),
  }),
});

export const saveAliyunRouteRpc = defineRpc({
  name: "power.aliyun_route_save",
  input: AliyunRouteDraftInputSchema.extend({
    serverId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    route: AliyunEcsRouteSummarySchema,
  }),
});

export const deleteAliyunRouteRpc = defineRpc({
  name: "power.aliyun_route_delete",
  input: z.object({
    serverId: z.string().trim().min(1).max(64),
  }),
  output: z.object({
    deleted: z.boolean(),
  }),
});

export const testAliyunRouteRpc = defineRpc({
  name: "power.aliyun_route_test",
  input: AliyunRouteDraftInputSchema,
  output: z.object({
    ok: z.boolean(),
    regionId: z.string(),
    instanceId: z.string().optional(),
    instanceName: z.string().optional(),
    status: z.string().optional(),
    publicIp: z.string().optional(),
    error: z.string().optional(),
  }),
});

export const executeAliyunRebootRpc = defineRpc({
  name: "power.aliyun_reboot",
  input: z.object({
    serverId: z.string().trim().min(1).max(64),
    label: z.string().trim().min(1).max(64),
    forceStop: z.boolean().default(false),
    confirmed: z.literal(true),
    requestId: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/),
  }),
  output: z.object({
    status: z.enum(["scheduled", "deduplicated"]),
    method: z.string(),
    message: z.string(),
    apiRequestId: z.string().optional(),
  }),
});
