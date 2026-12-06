import { describe, expect, it, vi } from "vitest";
import { LanPeerSchema } from "./contracts";
import type { RemotePaseoClient } from "./remote-power";
import {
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
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ command: "node.exe" }));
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

  it("relays Wake-on-LAN magic packets via an online LAN host", async () => {
    const { api, create, kill } = mockTarget(
      "/Users/dong/dev",
      '__PASEO_LAN_OK__:{"ok":true,"mac":"AA:BB:CC:DD:EE:02","packetsSent":6,"targets":["192.168.1.255","255.255.255.255"],"boundInterfaces":["192.168.1.10"]}',
    );
    const res = await sendRemoteWolViaHost(
      api,
      { serverId: "srv_mac", label: "Mac Mini" },
      { mac: "aa:bb:cc:dd:ee:02", broadcast: "192.168.1.255", port: 9, count: 3 },
    );
    expect(create).toHaveBeenCalledWith(expect.objectContaining({ command: "node" }));
    expect(res.ok).toBe(true);
    expect(res.packetsSent).toBe(6);
    expect(res.relayHostLabel).toBe("Mac Mini");
    expect(kill).toHaveBeenCalledTimes(1);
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
