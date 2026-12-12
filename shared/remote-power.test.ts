import { describe, expect, it, vi } from "vitest";
import { LanPeerSchema, type PowerAction } from "./contracts";
import {
  RemotePowerGuard,
  executeRemotePower,
  remotePowerActions,
  type RemotePaseoClient,
} from "./remote-power";

const host = { serverId: "a", label: "Host A" };
const desktop = LanPeerSchema.parse({
  id: "peer-a",
  serverId: "a",
  label: "Workstation",
  mac: "02:00:00:00:00:01",
});

function destination(directory: string | null) {
  const list = vi.fn().mockResolvedValue({
    entries: directory === null ? [] : [{ id: "ws", workspaceDirectory: directory }],
  });
  const create = vi
    .fn()
    .mockResolvedValue({ capture: async () => ({ lines: ["__PASEO_POWER_OK__"] }) });
  return {
    api: { workspaces: { list }, terminals: { create } } satisfies RemotePaseoClient,
    list,
    create,
  };
}

describe("remote power", () => {
  it.each(["cloud-us-server", "aliyun-us-node", "US VPS", "云主机", "aws-east", "Azure VM"])(
    "%s only offers reboot, including when it has a saved LAN peer",
    (label) => expect(remotePowerActions(label, desktop)).toEqual(["reboot"]),
  );

  it("treats unregistered hosts conservatively and respects the Mac shutdown setting", () => {
    expect(remotePowerActions(host.label)).toEqual(["reboot"]);
    expect(remotePowerActions(host.label, desktop)).toEqual(["sleep", "reboot", "shutdown"]);
    expect(remotePowerActions(host.label, { ...desktop, platform: "macos" }, false)).toEqual([
      "sleep",
      "reboot",
    ]);
  });

  it.each(["sleep", "shutdown"] as const)(
    "rejects %s on a cloud before creating a terminal",
    async (action) => {
      const { api, list } = destination("/srv");
      await expect(
        executeRemotePower(api, { ...host, label: "cloud-us-server" }, desktop, action, 3),
      ).rejects.toThrow("does not support");
      expect(list).not.toHaveBeenCalled();
    },
  );

  it("rejects a changed peer association, missing workspace or invalid delay", async () => {
    const { api, create } = destination(null);
    await expect(
      executeRemotePower(api, host, { ...desktop, serverId: "b" }, "sleep", 3),
    ).rejects.toThrow("does not match");
    await expect(executeRemotePower(api, host, undefined, "reboot", 0)).rejects.toThrow("Delay");
    await expect(executeRemotePower(api, host, undefined, "reboot", 3)).rejects.toThrow("active workspace");
    expect(create).not.toHaveBeenCalled();
  });

  it("skips archived and unresolvable workspaces before selecting the shell", async () => {
    const { api, list, create } = destination(null);
    list.mockResolvedValue({
      entries: [
        { id: "archived", workspaceDirectory: "/srv", archivedAt: "2025-01-01" },
        { id: "unknown", workspaceDirectory: "project" },
        { id: "windows", projectRootPath: "D:/project" },
      ],
    });
    await executeRemotePower(api, host, undefined, "reboot", 3);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceId: "windows", command: "powershell.exe" }),
    );
  });

  it.each(["C:\\work", "\\\\server\\share"])(
    "submits Windows reboot with explicit argv for %s",
    async (dir) => {
      const { api, create } = destination(dir);
      await executeRemotePower(api, host, undefined, "reboot", 3);
      expect(create).toHaveBeenCalledExactlyOnceWith({
        workspaceId: "ws",
        command: "powershell.exe",
        name: "Paseo Reboot · Host A",
        size: { rows: 24, cols: 1000 },
        args: [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          expect.stringMatching(/shutdown\.exe" \/r \/t 3;.*__PASEO_POWER_OK__'; Start-Sleep -Seconds 15/),
        ],
      });
    },
  );

  it.each(["sleep", "shutdown", "reboot"] satisfies PowerAction[])(
    "routes Unix %s with only validated arguments",
    async (action) => {
      const { api, create } = destination("/srv");
      const label = "Desktop $(untrusted)";
      await executeRemotePower(api, { ...host, label }, desktop, action, 4);
      const [terminal] = create.mock.calls[0];
      expect(terminal.workspaceId).toBe("ws");
      expect(terminal.command).toBe("/bin/sh");
      expect(terminal.size).toEqual({ rows: 24, cols: 1000 });
      expect(terminal.args[1]).toContain("exec sleep 15");
      expect(terminal.args.slice(2)).toEqual(["paseo-power", action, "4", "yes"]);
      expect(terminal.args.join(" ")).not.toContain(label);
      expect(terminal.name).toContain(label);
    },
  );
});

it("cleans up and reports unconfirmed dispatch when capture is unavailable", async () => {
  const { api, create } = destination("/srv");
  const kill = vi.fn().mockResolvedValue(undefined);
  create.mockResolvedValue({ kill });
  await expect(executeRemotePower(api, host, desktop, "sleep", 3)).rejects.toThrow(/confirm/);
  expect(kill).toHaveBeenCalledOnce();
});

it("does not trust echoed scripts and retries a transient capture error without resubmission", async () => {
  const { api, create } = destination("/srv");
  const capture = vi
    .fn()
    .mockRejectedValueOnce(new Error("temporary timeout"))
    .mockResolvedValueOnce({ lines: ["printf '__PASEO_POWER_OK__'"] })
    .mockResolvedValueOnce({ lines: ["__PASEO_POWER_ERR__:No permission"] });
  create.mockResolvedValue({ capture });
  await expect(
    executeRemotePower(api, host, desktop, "sleep", 3, true, { pollIntervalMs: 1 }),
  ).rejects.toThrow("No permission");
  expect(create).toHaveBeenCalledOnce();
});

it("blocks duplicate commands on the same host until the delay expires", async () => {
  vi.useFakeTimers();
  try {
    const guard = new RemotePowerGuard();
    const send = vi.fn().mockResolvedValue(undefined);
    await guard.submit("a", 30, send);
    vi.advanceTimersByTime(16000);
    await expect(guard.submit("a", 30, send)).rejects.toThrow("pending");
    await guard.submit("b", 3, send);
    vi.advanceTimersByTime(15000);
    await guard.submit("a", 3, send);
    expect(send).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
  }
});
