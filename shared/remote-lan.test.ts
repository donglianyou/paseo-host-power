import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { LanPeerSchema } from "./contracts";
import type { RemotePaseoClient } from "./remote-power";
import {
  POSIX_NODE_WRAPPER,
  inspectRemoteLanHost,
  pickOnlineLanRelayHost,
  probeRemotePeerViaHost,
  sendRemoteWolViaHost,
} from "./remote-lan";

const macPeer = LanPeerSchema.parse({
  id: "host_mac",
  serverId: "srv_mac",
  label: "Mac Mini",
  mac: "AA:BB:CC:DD:EE:01",
  ip: "192.168.1.10",
  broadcast: "192.168.1.255",
  platform: "macos",
});

const winPeer = LanPeerSchema.parse({
  id: "host_win",
  serverId: "srv_win",
  label: "Windows Dev",
  mac: "AA:BB:CC:DD:EE:02",
  ip: "192.168.1.20",
  broadcast: "192.168.1.255",
  platform: "windows",
});

function mockTarget(directory: string, outputLine: string) {
  const kill = vi.fn().mockResolvedValue(undefined);
  const capture = vi.fn().mockResolvedValue({ lines: [outputLine] });
  const create = vi.fn().mockResolvedValue({ capture, kill });
  const list = vi.fn().mockResolvedValue({ entries: [{ id: "ws1", workspaceDirectory: directory }] });
  return {
    api: { workspaces: { list }, terminals: { create } } satisfies RemotePaseoClient,
    create,
    capture,
    kill,
  };
}

describe("remote LAN relay", () => {
  it("picks an online same-subnet physical LAN host and skips cloud, offline, and target hosts", () => {
    const hosts = [
      { serverId: "srv_idc", label: "IDC美国服务器", status: "online" },
      { serverId: "srv_aliyun", label: "阿里云美国", status: "online" },
      { serverId: "srv_win", label: "Windows Dev", status: "offline" },
      { serverId: "srv_mac", label: "Mac Mini", status: "online" },
    ];
    const relay = pickOnlineLanRelayHost(hosts, [macPeer, winPeer], "srv_idc", winPeer);
    expect(relay?.serverId).toBe("srv_mac");

    const none = pickOnlineLanRelayHost(
      [
        { serverId: "srv_idc", label: "IDC美国服务器", status: "online" },
        { serverId: "srv_aliyun", label: "阿里云美国", status: "online" },
        { serverId: "srv_win", label: "Windows Dev", status: "offline" },
      ],
      [winPeer],
      "srv_idc",
      winPeer,
    );
    expect(none).toBeNull();
  });

  it("inspects a remote LAN host and computes broadcast address", async () => {
    const { api, create, kill } = mockTarget(
      "E:\\www\\project",
      '__PASEO_LAN_OK__:{"platform":"windows","hostname":"WIN-DEV","mac":"aa-bb-cc-dd-ee-02","ip":"192.168.1.20","netmask":"255.255.255.0","ifaceName":"Ethernet"}',
    );
    const info = await inspectRemoteLanHost(api, { serverId: "srv_win", label: "windows-dev" });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "node.exe",
        size: { rows: 24, cols: 1000 },
        args: expect.arrayContaining([expect.stringContaining("setTimeout(() => {}, 15000);")]),
      }),
    );
    expect(info).toEqual({
      platform: "windows",
      hostname: "WIN-DEV",
      mac: "AA:BB:CC:DD:EE:02",
      ip: "192.168.1.20",
      broadcast: "192.168.1.255",
      ifaceName: "Ethernet",
    });
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("sends long marker results without PTY wrapping and parses a wrapped response anyway", async () => {
    const { api, create, capture } = mockTarget("/Users/dong/dev", "");
    capture.mockResolvedValue({
      lines: [
        '__PASEO_LAN_OK__:{"ok":true,"mac":"AA:BB:CC:DD:EE:02","packetsSent":6,"targets":["192.168.1.2',
        '55","255.255.255.255"],"boundInterfaces":["192.168.1.10"]}',
      ],
    });
    const res = await sendRemoteWolViaHost(
      api,
      { serverId: "srv_mac", label: "Mac Mini" },
      { mac: "aa:bb:cc:dd:ee:02", broadcast: "192.168.1.255", port: 9, count: 3 },
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ size: { rows: 24, cols: 1000 } }),
    );
    expect(res.packetsSent).toBe(6);
  });

  it("surfaces the relay host's error marker instead of timing out", async () => {
    const { api, kill } = mockTarget(
      "/Users/dong/dev",
      "__PASEO_LAN_ERR__:Node.js not found on the relay host.",
    );
    await expect(
      sendRemoteWolViaHost(
        api,
        { serverId: "srv_mac", label: "Mac Mini" },
        { mac: "aa:bb:cc:dd:ee:02", broadcast: "192.168.1.255", port: 9, count: 3 },
      ),
    ).rejects.toThrow("Node.js not found on the relay host.");
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("keeps polling when OK_PREFIX is partially flushed on the first poll", async () => {
    const { api, capture, kill } = mockTarget("/Users/dong/dev", "");
    capture
      .mockResolvedValueOnce({
        lines: ['__PASEO_LAN_OK__:{"ok":true,"mac":"AA:BB:CC:DD:EE:02","packetsSent":'],
      })
      .mockResolvedValueOnce({
        lines: [
          '__PASEO_LAN_OK__:{"ok":true,"mac":"AA:BB:CC:DD:EE:02","packetsSent":6,"targets":["192.168.1.255"],"boundInterfaces":["192.168.1.10"]}',
        ],
      });
    const res = await sendRemoteWolViaHost(
      api,
      { serverId: "srv_mac", label: "Mac Mini" },
      { mac: "aa:bb:cc:dd:ee:02", broadcast: "192.168.1.255", port: 9, count: 3 },
    );
    expect(capture).toHaveBeenCalledTimes(2);
    expect(res.packetsSent).toBe(6);
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("relays Wake-on-LAN magic packets via an online LAN host with hold-open wrapper", async () => {
    const { api, create, kill } = mockTarget(
      "/Users/dong/dev",
      '__PASEO_LAN_OK__:{"ok":true,"mac":"AA:BB:CC:DD:EE:02","packetsSent":6,"targets":["192.168.1.255","255.255.255.255"],"boundInterfaces":["192.168.1.10"]}',
    );
    const res = await sendRemoteWolViaHost(
      api,
      { serverId: "srv_mac", label: "Mac Mini" },
      { mac: "aa:bb:cc:dd:ee:02", broadcast: "192.168.1.255", port: 9, count: 3 },
    );
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "/bin/sh",
        size: { rows: 24, cols: 1000 },
        args: expect.arrayContaining(["-c", POSIX_NODE_WRAPPER, "paseo-lan", "15"]),
      }),
    );
    expect(POSIX_NODE_WRAPPER).toContain('exec sleep "$hold_sec"');
    expect(POSIX_NODE_WRAPPER).not.toContain("exit 0");
    expect(res.ok).toBe(true);
    expect(res.packetsSent).toBe(6);
    expect(res.relayHostLabel).toBe("Mac Mini");
    expect(kill).toHaveBeenCalledTimes(1);
  });

  it("executes POSIX_NODE_WRAPPER cleanly with real newlines on both success and error", () => {
    if (process.platform === "win32") return;
    const okOut = execFileSync(
      "/bin/sh",
      [
        "-c",
        POSIX_NODE_WRAPPER,
        "paseo-lan",
        "0",
        'console.log("__PASEO_LAN_OK__:" + JSON.stringify({ ok: true }));',
      ],
      { encoding: "utf8" },
    );
    expect(okOut).toBe('__PASEO_LAN_OK__:{"ok":true}\n');

    const errOut = execFileSync(
      "/bin/sh",
      ["-c", POSIX_NODE_WRAPPER, "paseo-lan", "0", "process.exit(7);"],
      { encoding: "utf8" },
    );
    expect(errOut).toBe("__PASEO_LAN_ERR__:Relay Node.js script exited with code 7\n");
    expect(errOut).not.toContain("\\n");
  });

  it("relays LAN peer health probe via an online LAN host", async () => {
    const { api, kill } = mockTarget(
      "/Users/dong/dev",
      '__PASEO_LAN_OK__:{"ip":"192.168.1.20","port":6767,"tcpReachable":true,"healthOk":true,"latencyMs":4}',
    );
    const res = await probeRemotePeerViaHost(
      api,
      { serverId: "srv_mac", label: "Mac Mini" },
      { ip: "192.168.1.20", port: 6767 },
    );
    expect(res).toEqual({
      ip: "192.168.1.20",
      port: 6767,
      tcpReachable: true,
      healthOk: true,
      latencyMs: 4,
    });
    expect(kill).toHaveBeenCalledTimes(1);
  });
});

it("does not choose a relay registered on a different LAN or a target with no matching ID", () => {
  const hosts = [
    { serverId: "other", label: "Other", status: "online" },
    { serverId: "srv_mac", label: "Mac", status: "online" },
  ];
  const peers = [
    { ...macPeer, serverId: "other", ip: "10.0.1.2", broadcast: "10.0.1.255" },
    macPeer,
  ];
  expect(pickOnlineLanRelayHost(hosts, peers, "control", { ...macPeer, serverId: "" })).toBeNull();
});

it("refuses invalid relay input and missing path before creating a terminal", async () => {
  const { api, create } = mockTarget("", "");
  const host = { serverId: "lan", label: "LAN" };
  await expect(
    sendRemoteWolViaHost(api, host, { mac: winPeer.mac, broadcast: "abc" }),
  ).rejects.toThrow(/broadcast/i);
  await expect(probeRemotePeerViaHost(api, host, { ip: winPeer.ip, port: 0 })).rejects.toThrow(
    /port/i,
  );
  await expect(inspectRemoteLanHost(api, host)).rejects.toThrow(/path/i);
  expect(create).not.toHaveBeenCalled();
});

it("rejects conflicting directed broadcasts even when the addresses share a /24", () => {
  const relay = { serverId: "srv_mac", label: "Mac", status: "online" };
  const target = { ...winPeer, ip: "192.168.1.150", broadcast: "192.168.1.255" };
  const other = { ...macPeer, broadcast: "192.168.1.127" };
  for (const ip of [other.ip, ""]) {
    expect(pickOnlineLanRelayHost([relay], [{ ...other, ip }], "control", target)).toBeNull();
  }
  expect(pickOnlineLanRelayHost([relay], [{ ...other, broadcast: "" }], "control", target)).toBe(
    relay,
  );
  expect(pickOnlineLanRelayHost([relay], [], "control", target)).toBe(relay);
});

it("retries only the relay capture after a transient error and ignores echoed markers", async () => {
  const { api, create, capture, kill } = mockTarget("/srv", "");
  capture
    .mockRejectedValueOnce(new Error("transient network error"))
    .mockResolvedValueOnce({ lines: ["console.log('__PASEO_LAN_ERR__:' + error)"] })
    .mockResolvedValueOnce({ lines: ['__PASEO_LAN_OK__:{"tcpReachable":true,"healthOk":true}'] });
  const result = await probeRemotePeerViaHost(
    api,
    { serverId: "relay", label: "Relay" },
    { ip: winPeer.ip, port: 6767 },
  );
  expect(result.healthOk).toBe(true);
  expect(create).toHaveBeenCalledOnce();
  expect(kill).toHaveBeenCalledOnce();
});

it("stops waiting for a stalled relay capture and cleanup at the deadline", async () => {
  vi.useFakeTimers();
  try {
    const { api, create, capture, kill } = mockTarget("/srv", "");
    capture.mockReturnValue(new Promise<never>(() => {}));
    kill.mockReturnValue(new Promise<never>(() => {}));
    const result = probeRemotePeerViaHost(
      api,
      { serverId: "relay", label: "Relay" },
      { ip: winPeer.ip, port: 6767 },
    ).then(
      () => "confirmed",
      (error: Error) => error.message,
    );
    await vi.advanceTimersByTimeAsync(10001);
    expect(await Promise.race([result, Promise.resolve("still waiting")])).toMatch(/Timed out/);
    expect(create).toHaveBeenCalledOnce();
    expect(kill).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
