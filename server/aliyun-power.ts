import crypto from "node:crypto";
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import {
  isValidAliyunAccessKey,
  isValidAliyunInstanceId,
  isValidAliyunRegionId,
  isValidIpv4,
  type AliyunEcsRouteSummary,
  type AliyunRouteDraftInput,
} from "../shared/contracts";

export interface StoredAliyunRoute {
  serverId: string;
  regionId: string;
  instanceId: string;
  instanceName?: string;
  publicIp?: string;
  accessKeyId: string;
  accessKeySecret: string;
  notes: string;
}

export interface AliyunInstanceInfo {
  instanceId: string;
  instanceName?: string;
  regionId: string;
  status?: string;
  publicIp?: string;
}

export interface AliyunTestResult {
  ok: boolean;
  regionId: string;
  instanceId?: string;
  instanceName?: string;
  status?: string;
  publicIp?: string;
  error?: string;
}

export interface AliyunRebootResult {
  status: "scheduled" | "deduplicated";
  method: string;
  message: string;
  apiRequestId?: string;
}

export function percentEncodeAliyun(value: string): string {
  return encodeURIComponent(value).replace(/[!'()*]/g, (ch) =>
    `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function formatAliyunTimestamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function buildSignedAliyunRpcBody(
  params: Record<string, string>,
  accessKeySecret: string,
  method: "POST" | "GET" = "POST",
): { body: string; signature: string; canonicalQuery: string } {
  const keys = Object.keys(params)
    .filter((key) => key !== "Signature" && params[key] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const canonicalQuery = keys
    .map((key) => `${percentEncodeAliyun(key)}=${percentEncodeAliyun(params[key])}`)
    .join("&");

  const stringToSign = `${method}&${percentEncodeAliyun("/")}&${percentEncodeAliyun(canonicalQuery)}`;
  const signature = crypto
    .createHmac("sha1", `${accessKeySecret}&`)
    .update(stringToSign, "utf8")
    .digest("base64");

  const body = `${canonicalQuery}&Signature=${percentEncodeAliyun(signature)}`;
  return { body, signature, canonicalQuery };
}

export function maskAccessKeyId(accessKeyId: string): string {
  const trimmed = accessKeyId.trim();
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}****`;
  return `${trimmed.slice(0, 6)}****${trimmed.slice(-4)}`;
}

export function toAliyunRouteSummary(route: StoredAliyunRoute): AliyunEcsRouteSummary {
  return {
    serverId: route.serverId,
    regionId: route.regionId,
    instanceId: route.instanceId,
    ...(route.instanceName ? { instanceName: route.instanceName } : {}),
    ...(route.publicIp ? { publicIp: route.publicIp } : {}),
    accessKeyIdMasked: maskAccessKeyId(route.accessKeyId),
    hasSecret: route.accessKeySecret.length > 0,
    notes: route.notes,
  };
}

export function translateAliyunApiError(code?: string, message?: string): string {
  const normalizedCode = (code ?? "").trim();
  if (/InvalidAccessKeyId/i.test(normalizedCode)) {
    return "Alibaba Cloud AccessKey ID does not exist or is disabled";
  }
  if (/SignatureDoesNotMatch/i.test(normalizedCode)) {
    return "Alibaba Cloud AccessKey Secret is incorrect (signature mismatch)";
  }
  if (/Forbidden|NoPermission|Unauthorized/i.test(normalizedCode)) {
    return "AccessKey lacks required ECS permissions (DescribeInstances and RebootInstance)";
  }
  if (/IncorrectInstanceStatus/i.test(normalizedCode)) {
    return "Target ECS instance cannot be rebooted in its current status";
  }
  if (/InvalidInstanceId/i.test(normalizedCode)) {
    return "ECS instance ID was not found in the selected region";
  }
  if (/InvalidRegionId/i.test(normalizedCode)) {
    return "Invalid Alibaba Cloud region ID (e.g. us-west-1 or us-east-1)";
  }
  if (normalizedCode && message) {
    return `Alibaba Cloud API error (${normalizedCode}): ${message}`;
  }
  return message || normalizedCode || "Alibaba Cloud ECS API request failed";
}

export type AliyunRpcTransport = (input: {
  endpointHost: string;
  body: string;
  timeoutMs: number;
}) => Promise<{ statusCode: number; body: string }>;

function defaultAliyunTransport(input: {
  endpointHost: string;
  body: string;
  timeoutMs: number;
}): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: input.endpointHost,
        port: 443,
        path: "/",
        method: "POST",
        timeout: input.timeoutMs,
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": Buffer.byteLength(input.body, "utf8"),
          Accept: "application/json",
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("Alibaba Cloud ECS API request timed out"));
    });
    req.on("error", (err) => reject(err));
    req.write(input.body);
    req.end();
  });
}

function resolveRoutesFilePath(deps?: { paseoHome?: string; homedir?: () => string }): string {
  const home = deps?.homedir?.() ?? os.homedir();
  const paseoHome = deps?.paseoHome ?? (process.env.PASEO_HOME?.trim() || path.join(home, ".paseo"));
  return path.join(paseoHome, "plugin-data", "host-power", "aliyun-routes.json");
}

interface AliyunDescribeInstanceItem {
  InstanceId?: string;
  InstanceName?: string;
  RegionId?: string;
  Status?: string;
  PublicIpAddress?: { IpAddress?: string[] };
  EipAddress?: { IpAddress?: string };
}

interface AliyunApiResponse {
  RequestId?: string;
  Code?: string;
  Message?: string;
  Instances?: { Instance?: AliyunDescribeInstanceItem[] };
}

export class AliyunPowerService {
  private readonly completedRequests = new Map<
    string,
    { expiresAt: number; result: AliyunRebootResult }
  >();
  private readonly cooldownByServer = new Map<string, number>();
  private readonly inFlightServers = new Set<string>();

  constructor(
    private readonly deps: {
      paseoHome?: string;
      homedir?: () => string;
      transport?: AliyunRpcTransport;
      now?: () => number;
      nonce?: () => string;
      cooldownMs?: number;
    } = {},
  ) {}

  private get filePath(): string {
    return resolveRoutesFilePath(this.deps);
  }

  private async readStore(): Promise<Record<string, StoredAliyunRoute>> {
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as { routes?: Record<string, StoredAliyunRoute> };
      if (parsed && parsed.routes && typeof parsed.routes === "object") {
        return parsed.routes;
      }
      return {};
    } catch {
      return {};
    }
  }

  private async writeStore(routes: Record<string, StoredAliyunRoute>): Promise<void> {
    const dir = path.dirname(this.filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    const payload = `${JSON.stringify({ version: 1, routes }, null, 2)}\n`;
    await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    await chmod(tmpPath, 0o600).catch(() => {});
    await rename(tmpPath, this.filePath);
    await chmod(this.filePath, 0o600).catch(() => {});
  }

  private async callEcsApi(
    action: "DescribeInstances" | "RebootInstance",
    regionId: string,
    accessKeyId: string,
    accessKeySecret: string,
    extraParams: Record<string, string>,
  ): Promise<AliyunApiResponse> {
    const now = (this.deps.now ?? Date.now)();
    const params: Record<string, string> = {
      Action: action,
      Version: "2014-05-26",
      Format: "JSON",
      AccessKeyId: accessKeyId,
      SignatureMethod: "HMAC-SHA1",
      SignatureVersion: "1.0",
      SignatureNonce: (this.deps.nonce ?? (() => crypto.randomUUID()))(),
      Timestamp: formatAliyunTimestamp(new Date(now)),
      RegionId: regionId,
      ...extraParams,
    };

    const { body } = buildSignedAliyunRpcBody(params, accessKeySecret, "POST");
    const transport = this.deps.transport ?? defaultAliyunTransport;
    const endpointHost = `ecs.${regionId}.aliyuncs.com`;

    const response = await transport({ endpointHost, body, timeoutMs: 12_000 });
    let parsed: AliyunApiResponse;
    try {
      parsed = JSON.parse(response.body) as AliyunApiResponse;
    } catch {
      throw new Error(`Invalid response from Alibaba Cloud API (HTTP ${response.statusCode})`);
    }

    if (response.statusCode >= 400 || parsed.Code) {
      throw new Error(translateAliyunApiError(parsed.Code, parsed.Message));
    }
    return parsed;
  }

  private async describeTargetInstance(params: {
    regionId: string;
    instanceId?: string;
    publicIp?: string;
    accessKeyId: string;
    accessKeySecret: string;
  }): Promise<AliyunInstanceInfo> {
    const toInfo = (item: AliyunDescribeInstanceItem): AliyunInstanceInfo => {
      const ip =
        item.EipAddress?.IpAddress?.trim() ||
        item.PublicIpAddress?.IpAddress?.[0]?.trim() ||
        params.publicIp ||
        undefined;
      return {
        instanceId: item.InstanceId ?? "",
        ...(item.InstanceName ? { instanceName: item.InstanceName } : {}),
        regionId: item.RegionId || params.regionId,
        ...(item.Status ? { status: item.Status } : {}),
        ...(ip ? { publicIp: ip } : {}),
      };
    };

    if (params.instanceId) {
      const res = await this.callEcsApi(
        "DescribeInstances",
        params.regionId,
        params.accessKeyId,
        params.accessKeySecret,
        { InstanceIds: JSON.stringify([params.instanceId]) },
      );
      const found = res.Instances?.Instance?.[0];
      if (!found?.InstanceId) {
        throw new Error(`Instance ${params.instanceId} was not found in region ${params.regionId}`);
      }
      return toInfo(found);
    }

    if (params.publicIp) {
      const byPublic = await this.callEcsApi(
        "DescribeInstances",
        params.regionId,
        params.accessKeyId,
        params.accessKeySecret,
        { PublicIpAddresses: JSON.stringify([params.publicIp]) },
      );
      const foundPublic = byPublic.Instances?.Instance?.[0];
      if (foundPublic?.InstanceId) {
        return toInfo(foundPublic);
      }

      const byEip = await this.callEcsApi(
        "DescribeInstances",
        params.regionId,
        params.accessKeyId,
        params.accessKeySecret,
        { EipAddresses: JSON.stringify([params.publicIp]) },
      );
      const foundEip = byEip.Instances?.Instance?.[0];
      if (foundEip?.InstanceId) {
        return toInfo(foundEip);
      }

      throw new Error(
        `No ECS instance with public IP ${params.publicIp} found in region ${params.regionId}; verify the region ID or enter the instance ID directly`,
      );
    }

    throw new Error("Provide either an ECS instance ID or a public IP address");
  }

  private async resolveCredentials(input: AliyunRouteDraftInput): Promise<{
    regionId: string;
    instanceId: string;
    publicIp: string;
    accessKeyId: string;
    accessKeySecret: string;
    notes: string;
    existing?: StoredAliyunRoute;
  }> {
    const store = await this.readStore();
    const existing = input.serverId ? store[input.serverId] : undefined;

    const regionId = input.regionId.trim();
    if (!isValidAliyunRegionId(regionId)) {
      throw new Error("Invalid Alibaba Cloud region ID (e.g. us-west-1)");
    }
    const instanceId = (input.instanceId ?? "").trim();
    if (instanceId && !isValidAliyunInstanceId(instanceId)) {
      throw new Error("Invalid ECS instance ID format (e.g. i-example123)");
    }
    const publicIp = (input.publicIp ?? "").trim();
    if (publicIp && !isValidIpv4(publicIp)) {
      throw new Error("Invalid public IPv4 address format");
    }
    if (!instanceId && !publicIp) {
      throw new Error("Provide an ECS instance ID or public IP address");
    }

    const accessKeyId = (input.accessKeyId ?? "").trim() || existing?.accessKeyId || "";
    const accessKeySecret = (input.accessKeySecret ?? "").trim() || existing?.accessKeySecret || "";
    if (!accessKeyId || !isValidAliyunAccessKey(accessKeyId)) {
      throw new Error("Please enter a valid Alibaba Cloud AccessKey ID");
    }
    if (!accessKeySecret) {
      throw new Error("Please enter an Alibaba Cloud AccessKey Secret");
    }

    return {
      regionId,
      instanceId,
      publicIp,
      accessKeyId,
      accessKeySecret,
      notes: (input.notes ?? existing?.notes ?? "").trim(),
      existing,
    };
  }

  async listRoutes(): Promise<AliyunEcsRouteSummary[]> {
    const store = await this.readStore();
    return Object.values(store).map(toAliyunRouteSummary);
  }

  async testRoute(input: AliyunRouteDraftInput): Promise<AliyunTestResult> {
    const regionId = input.regionId.trim();
    try {
      const resolved = await this.resolveCredentials(input);
      const info = await this.describeTargetInstance(resolved);
      return {
        ok: true,
        regionId: info.regionId,
        instanceId: info.instanceId,
        ...(info.instanceName ? { instanceName: info.instanceName } : {}),
        ...(info.status ? { status: info.status } : {}),
        ...(info.publicIp ? { publicIp: info.publicIp } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        regionId,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async saveRoute(
    input: AliyunRouteDraftInput & { serverId: string },
  ): Promise<AliyunEcsRouteSummary> {
    const resolved = await this.resolveCredentials(input);
    let finalInstanceId = resolved.instanceId;
    let instanceName = resolved.existing?.instanceName;
    let finalPublicIp = resolved.publicIp || resolved.existing?.publicIp;

    if (!finalInstanceId) {
      const info = await this.describeTargetInstance(resolved);
      finalInstanceId = info.instanceId;
      instanceName = info.instanceName;
      finalPublicIp = info.publicIp ?? finalPublicIp;
    }

    const store = await this.readStore();
    const record: StoredAliyunRoute = {
      serverId: input.serverId.trim(),
      regionId: resolved.regionId,
      instanceId: finalInstanceId,
      ...(instanceName ? { instanceName } : {}),
      ...(finalPublicIp ? { publicIp: finalPublicIp } : {}),
      accessKeyId: resolved.accessKeyId,
      accessKeySecret: resolved.accessKeySecret,
      notes: resolved.notes,
    };
    store[record.serverId] = record;
    await this.writeStore(store);
    return toAliyunRouteSummary(record);
  }

  async deleteRoute(serverId: string): Promise<boolean> {
    const store = await this.readStore();
    if (!(serverId in store)) return false;
    delete store[serverId];
    await this.writeStore(store);
    return true;
  }

  async executeReboot(input: {
    serverId: string;
    label: string;
    forceStop: boolean;
    confirmed: boolean;
    requestId: string;
  }): Promise<AliyunRebootResult> {
    if (!input.confirmed) {
      throw new Error("Confirmation is required before rebooting");
    }
    const now = (this.deps.now ?? Date.now)();
    for (const [id, entry] of this.completedRequests) {
      if (entry.expiresAt <= now) this.completedRequests.delete(id);
    }
    const existingResult = this.completedRequests.get(input.requestId);
    if (existingResult) {
      return { ...existingResult.result, status: "deduplicated" };
    }
    if (this.inFlightServers.has(input.serverId)) {
      throw new Error(`A reboot command for "${input.label}" is already in progress`);
    }
    const cooldownUntil = this.cooldownByServer.get(input.serverId) ?? 0;
    if (cooldownUntil > now) {
      const remain = Math.ceil((cooldownUntil - now) / 1000);
      throw new Error(`Reboot for "${input.label}" is in cooldown; retry in ${remain}s`);
    }

    const store = await this.readStore();
    const route = store[input.serverId];
    if (!route) {
      throw new Error(`No Alibaba Cloud ECS API route is configured for "${input.label}"`);
    }

    this.inFlightServers.add(input.serverId);
    try {
      const res = await this.callEcsApi(
        "RebootInstance",
        route.regionId,
        route.accessKeyId,
        route.accessKeySecret,
        {
          InstanceId: route.instanceId,
          ForceStop: input.forceStop ? "true" : "false",
        },
      );
      const method = input.forceStop
        ? "aliyun.ecs.RebootInstance(force)"
        : "aliyun.ecs.RebootInstance";
      const result: AliyunRebootResult = {
        status: "scheduled",
        method,
        message: `Dispatched ${input.forceStop ? "force reboot" : "reboot"} to "${input.label}" (${route.instanceId}) via Alibaba Cloud ECS API`,
        ...(res.RequestId ? { apiRequestId: res.RequestId } : {}),
      };
      this.cooldownByServer.set(input.serverId, now + (this.deps.cooldownMs ?? 15_000));
      this.completedRequests.set(input.requestId, {
        expiresAt: now + 10 * 60_000,
        result,
      });
      return result;
    } finally {
      this.inFlightServers.delete(input.serverId);
    }
  }
}
