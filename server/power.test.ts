import { EventEmitter } from "node:events";
import http from "node:http";
import net from "node:net";
import { runInNewContext } from "node:vm";
import { probeRemotePeerViaHost } from "../shared/remote-lan";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import {
  CLOUD_HOST_REBOOT_ONLY,
  CONTAINER_POWER_BLOCKED,
  PowerSettingsSchema,
  computeBroadcastAddress,
  getLocalInfoRpc,
  probePeerRpc,
  sendWolRpc,
  normalizeMacAddress,
  sameSubnet,
} from "../shared/contracts";
import { hasCloudHostIdentity, detectHostEnvironment } from "./host-environment";
import * as network from "./network";
import { buildMagicPacket, classifyInterfaceKind, parseMacIfconfigAddress } from "./network";
import {
  LocalPowerService,
  buildLocalPowerCommand,
  parseMacPmsetOutput,
  type PowerSpawnSpec,
} from "./power";

vi.mock("./host-environment", { spy: true });
vi.mock("./network", { spy: true });

beforeEach(() => {
  vi.mocked(detectHostEnvironment).mockResolvedValue("physical");
});

describe("cloud host protection", () => {
  it.each([
    ["Amazon EC2", ""],
    ["Google Compute Engine", ""],
    ["Alibaba Cloud", ""],
    ["Microsoft Corporation\nVirtual Machine", "azure\n"],
    ["QEMU\nStandard PC (Q35 + ICH9, 2009)", "hetzner"],
  ])("recognizes cloud identity from %s / %s", (hardware, cloudId) => {
    expect(hasCloudHostIdentity(hardware, cloudId)).toBe(true);
  });

  it.each(["Dell Inc.\nOptiPlex 7000", "Apple Inc.\nMacmini9,1", "QEMU\nSeaBIOS"])(
    "permits hardware without a cloud identity (%s)",
    (hardware) => {
      expect(hasCloudHostIdentity(hardware, "nocloud")).toBe(false);
    },
  );

  it.each([
    ["cloud", CLOUD_HOST_REBOOT_ONLY, true],
    ["container", CONTAINER_POWER_BLOCKED, false],
  ] as const)(
    "limits %s controls in the info and LAN RPCs",
    async (environment, reason, reboot) => {
      vi.mocked(detectHostEnvironment).mockResolvedValue(environment);
      const handle = vi.fn();
      const wake = vi.mocked(network.sendWakeOnLan);
      const probe = vi.mocked(network.probeLanPeer);
      contribute({ handle, registerSettings: vi.fn() } as unknown as PluginServerContext);
      const rpc = (contract: object, input: object): Promise<unknown> => {
        const handler = handle.mock.calls.find(([definition]) => definition === contract)?.[1];
        expect(handler).toEqual(expect.any(Function));
        return handler(input);
      };

      await expect(rpc(getLocalInfoRpc, {})).resolves.toMatchObject({
        environment,
        interfaces: [],
        capabilities: {
          sleep: false,
          reboot,
          shutdown: false,
          wolFromShutdown: false,
          wolFromSleep: false,
        },
      });
      await expect(
        rpc(sendWolRpc, { mac: "02:00:00:00:00:01", port: 9, count: 1 }),
      ).rejects.toThrow(reason);
      await expect(rpc(probePeerRpc, { ip: "127.0.0.1", port: 1, timeoutMs: 300 })).rejects.toThrow(
        reason,
      );
      expect(wake).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["container", "reboot", CONTAINER_POWER_BLOCKED],
    ["container", "sleep", CONTAINER_POWER_BLOCKED],
    ["container", "shutdown", CONTAINER_POWER_BLOCKED],
    ["cloud", "sleep", CLOUD_HOST_REBOOT_ONLY],
    ["cloud", "shutdown", CLOUD_HOST_REBOOT_ONLY],
  ] as const)("refuses %s %s before dispatch", async (environment, action, reason) => {
    vi.mocked(detectHostEnvironment).mockResolvedValue(environment);
    const spawnDetached = vi.fn();
    const checkPasswordlessSudo = vi.fn();
    const service = new LocalPowerService({
      platform: "linux",
      spawnDetached,
      checkPasswordlessSudo,
    });
    await expect(
      service.executeLocal({
        action,
        delaySeconds: 3,
        confirmed: true,
        requestId: "req_denied",
      }),
    ).rejects.toThrow(reason);
    expect(spawnDetached).not.toHaveBeenCalled();
    expect(checkPasswordlessSudo).not.toHaveBeenCalled();
  });

  it("dispatches a confirmed reboot on a cloud VM", async () => {
    vi.mocked(detectHostEnvironment).mockResolvedValue("cloud");
    const spawnDetached = vi.fn();
    const service = new LocalPowerService({
      platform: "linux",
      spawnDetached,
      checkPasswordlessSudo: async () => true,
    });
    await expect(
      service.executeLocal({
        action: "reboot",
        delaySeconds: 3,
        confirmed: true,
        requestId: "cloud_reboot",
      }),
    ).resolves.toMatchObject({ action: "reboot", method: "linux.systemctl.reboot" });
    expect(spawnDetached).toHaveBeenCalledOnce();
  });
});

describe("host-power contracts and WOL helpers", () => {
  it("normalizes colon, dash, and bare MAC addresses", () => {
    expect(normalizeMacAddress("02:00:00:00:00:01")).toBe("02:00:00:00:00:01");
    expect(normalizeMacAddress("02-00-00-00-00-02")).toBe("02:00:00:00:00:02");
    expect(normalizeMacAddress("020000000003")).toBe("02:00:00:00:00:03");
    expect(normalizeMacAddress("not-a-mac")).toBeNull();
  });

  it("computes IPv4 subnet broadcast and subnet membership", () => {
    expect(computeBroadcastAddress("192.168.1.13", "255.255.255.0")).toBe("192.168.1.255");
    expect(computeBroadcastAddress("10.0.2.5", "255.255.0.0")).toBe("10.0.255.255");
    expect(sameSubnet("192.168.1.13", "192.168.1.6", "255.255.255.0")).toBe(true);
    expect(sameSubnet("192.168.1.13", "192.168.2.6", "255.255.255.0")).toBe(false);
  });

  it("builds a standard 102-byte Wake-on-LAN magic packet", () => {
    const pkt = buildMagicPacket("02:00:00:00:00:01");
    expect(pkt.length).toBe(102);
    expect([...pkt.subarray(0, 6)]).toEqual([0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const macBytes = [0x02, 0x00, 0x00, 0x00, 0x00, 0x01];
    for (let i = 0; i < 16; i += 1) {
      expect([...pkt.subarray(6 + i * 6, 6 + (i + 1) * 6)]).toEqual(macBytes);
    }
  });

  it("classifies virtual, wifi, and wired adapters accurately", () => {
    expect(classifyInterfaceKind("vEthernet (WSL)")).toBe("virtual");
    expect(classifyInterfaceKind("Local Area Connection", "Ethernet")).toBe("wired");
    expect(classifyInterfaceKind("lo0")).toBe("virtual");
    expect(classifyInterfaceKind("utun4")).toBe("virtual");
    expect(classifyInterfaceKind("en0", "Wi-Fi")).toBe("wifi");
    expect(classifyInterfaceKind("en0", "Ethernet")).toBe("wired");
    expect(classifyInterfaceKind("以太网")).toBe("wired");
  });

  it("defaults allowMacShutdown to true while still allowing explicit false", () => {
    expect(PowerSettingsSchema.parse({}).allowMacShutdown).toBe(true);
    expect(PowerSettingsSchema.parse({ allowMacShutdown: false }).allowMacShutdown).toBe(false);
  });

  it("reads the active Ethernet address from macOS ifconfig and rejects placeholders", () => {
    expect(
      parseMacIfconfigAddress("en0: flags=8863\n\tether 02:00:00:00:00:02\n\tinet 192.168.1.13"),
    ).toBe("02:00:00:00:00:02");
    expect(parseMacIfconfigAddress("\tether 02:00:00:00:00:00\n")).toBeNull();
    expect(parseMacIfconfigAddress("\tether 00:00:00:00:00:00\n")).toBeNull();
    expect(parseMacIfconfigAddress("\tinet 192.168.1.13\n")).toBeNull();
  });
});

describe("LocalPowerService", () => {
  it("parses macOS pmset -g output", () => {
    const parsed = parseMacPmsetOutput(`
Currently in use:
 standby              1
 womp                 1
 sleep                0
 tcpkeepalive         1
 autorestart          1
 hibernatemode        0
`);
    expect(parsed).toEqual({
      womp: 1,
      sleep: 0,
      standby: 1,
      tcpkeepalive: 1,
      autorestart: 1,
      hibernatemode: 0,
    });
  });

  it("builds native Windows sleep, reboot, and shutdown commands", () => {
    const sleepCmd = buildLocalPowerCommand("windows", "sleep", 3);
    expect(sleepCmd.command).toBe("powershell.exe");
    expect(sleepCmd.method).toBe("win32.SetSuspendState");
    expect(sleepCmd.args).toContain("-EncodedCommand");

    const shutdownCmd = buildLocalPowerCommand("windows", "shutdown", 4);
    expect(shutdownCmd.command).toBe("shutdown.exe");
    expect(shutdownCmd.args.slice(0, 3)).toEqual(["/s", "/t", "4"]);

    const rebootCmd = buildLocalPowerCommand("windows", "reboot", 2);
    expect(rebootCmd.args.slice(0, 3)).toEqual(["/r", "/t", "2"]);
  });

  it("builds native macOS pmset sleep and sudo/osascript shutdown commands", () => {
    const sleepCmd = buildLocalPowerCommand("macos", "sleep", 2);
    expect(sleepCmd.method).toBe("macos.pmset.sleepnow");
    expect(sleepCmd.args[1]).toContain("/usr/bin/pmset sleepnow");

    const sudoShutdown = buildLocalPowerCommand("macos", "shutdown", 3, {
      passwordlessSudo: true,
    });
    expect(sudoShutdown.method).toBe("macos.sudo.shutdown.h");

    const scriptShutdown = buildLocalPowerCommand("macos", "shutdown", 3, {
      passwordlessSudo: false,
    });
    expect(scriptShutdown.method).toBe("macos.osascript.shutdown");
  });

  it("deduplicates requestId and enforces cooldown", async () => {
    const spawned: PowerSpawnSpec[] = [];
    let currentTime = 1_000_000;
    const service = new LocalPowerService({
      platform: "macos",
      now: () => currentTime,
      cooldownMs: 15_000,
      spawnDetached: async (spec) => {
        spawned.push(spec);
      },
      checkPasswordlessSudo: async () => false,
    });

    const first = await service.executeLocal({
      action: "sleep",
      delaySeconds: 2,
      confirmed: true,
      requestId: "req_12345678",
    });
    expect(first.status).toBe("scheduled");
    expect(spawned).toHaveLength(1);

    const dup = await service.executeLocal({
      action: "sleep",
      delaySeconds: 2,
      confirmed: true,
      requestId: "req_12345678",
    });
    expect(dup.status).toBe("deduplicated");
    expect(spawned).toHaveLength(1);

    await expect(
      service.executeLocal({
        action: "sleep",
        delaySeconds: 2,
        confirmed: true,
        requestId: "req_87654321",
      }),
    ).rejects.toThrow(/cooldown/i);

    currentTime += 16_000;
    const afterCooldown = await service.executeLocal({
      action: "sleep",
      delaySeconds: 2,
      confirmed: true,
      requestId: "req_87654321",
    });
    expect(afterCooldown.status).toBe("scheduled");
    expect(spawned).toHaveLength(2);
  });

  it("rejects unconfirmed execution", async () => {
    const spawnDetached = vi.fn();
    const service = new LocalPowerService({
      platform: "windows",
      spawnDetached,
    });
    await expect(
      service.executeLocal({
        action: "shutdown",
        delaySeconds: 3,
        confirmed: false,
        requestId: "req_unconfirmed",
      }),
    ).rejects.toThrow(/Confirmation is required/i);
    expect(spawnDetached).not.toHaveBeenCalled();
  });
});

it("keeps a delayed action exclusive and rejects conflicting request IDs", async () => {
  let now = 1;
  const spawnDetached = vi.fn();
  const service = new LocalPowerService({ platform: "windows", now: () => now, spawnDetached });
  const input = {
    action: "reboot" as const,
    delaySeconds: 30,
    confirmed: true,
    requestId: "request-long",
  };
  await service.executeLocal(input);
  now += 16000;
  await expect(service.executeLocal({ ...input, action: "shutdown" })).rejects.toThrow(/request/i);
  await expect(service.executeLocal({ ...input, requestId: "another-id" })).rejects.toThrow(
    /cooldown/i,
  );
  expect(spawnDetached).toHaveBeenCalledOnce();
});

it("enforces the macOS shutdown preference on the daemon", async () => {
  const spawnDetached = vi.fn();
  const service = new LocalPowerService({
    platform: "macos",
    spawnDetached,
    allowMacShutdown: async () => false,
  });
  await expect(
    service.executeLocal({
      action: "shutdown",
      delaySeconds: 3,
      confirmed: true,
      requestId: "mac-block",
    }),
  ).rejects.toThrow(/disabled/);
  expect(spawnDetached).not.toHaveBeenCalled();
});

function mockHealthTransport(statusCode: number, body: string) {
  const connect = vi.spyOn(net, "createConnection").mockImplementation(() => {
    const socket = new net.Socket();
    queueMicrotask(() => socket.emit("connect"));
    return socket;
  });
  const get = vi.spyOn(http, "get").mockImplementation((...args: unknown[]) => {
    const callback = args.at(-1) as (response: http.IncomingMessage) => void;
    const request = Object.assign(new EventEmitter(), { destroy: vi.fn() });
    queueMicrotask(() => {
      const response = new http.IncomingMessage(new net.Socket());
      response.statusCode = statusCode;
      callback(response);
      if (body === "aborted") response.emit("aborted");
      else if (body !== "stalled") {
        response.emit("data", body);
        response.emit("end");
      }
    });
    return request as unknown as http.ClientRequest;
  });
  return () => {
    get.mockRestore();
    connect.mockRestore();
  };
}

describe.each(["local", "relay"])("%s Paseo health checks", (mode) => {
  it.each([
    [200, '{"ok":false}', false],
    [200, "<html>login</html>", false],
    [204, '{"status":"ok"}', false],
    [200, '{"status":"ok","extra":"' + "x".repeat(4096) + '"}', false],
    [200, '{"status":"ok","timestamp":"2026-12-15T09:51:10Z"}', true],
    [200, "aborted", false],
    [200, "stalled", false],
  ] as const)(
    "validates response %# and keeps the TCP result",
    async (statusCode, body, healthOk) => {
      vi.useFakeTimers();
      const restore = mockHealthTransport(statusCode, body);
      try {
        const input = { ip: "192.0.2.7", port: 6767, timeoutMs: 300 };
        const result =
          mode === "local"
            ? network.probeLanPeer(input.ip, input.port, input.timeoutMs)
            : probeRemotePeerViaHost(
                {
                  workspaces: {
                    list: async () => ({ entries: [{ id: "ws", workspaceDirectory: "/dev" }] }),
                  },
                  terminals: {
                    create: async ({ args }) => {
                      const lines: string[] = [];
                      const script = args![args!.indexOf("15") + 1];
                      runInNewContext(script, {
                        require: (name: string) => (name === "http" ? http : net),
                        process: { argv: ["node", input.ip, "6767", "300"] },
                        console: { log: (line: string) => lines.push(line) },
                        setTimeout,
                        clearTimeout,
                        Buffer,
                      });
                      return { capture: async () => ({ lines }) };
                    },
                  },
                },
                { serverId: "relay", label: "LAN" },
                input,
              );
        await vi.advanceTimersByTimeAsync(650);
        expect(await Promise.race([result, Promise.resolve("still waiting")])).toMatchObject({
          tcpReachable: true,
          healthOk,
        });
      } finally {
        restore();
        vi.useRealTimers();
      }
    },
  );
});
