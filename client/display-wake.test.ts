import { describe, expect, it, vi } from "vitest";
import type { RemotePaseoClient } from "../shared/remote-power";
import { requestWindowsDisplay, wakeButtonKey } from "./display-wake";

const pc = { platform: "windows", serverId: "pc", wakeMode: "shutdown" } as const;

function online(output: string) {
  const create = vi.fn(async () => ({ capture: async () => ({ lines: [output] }) }));
  const api: RemotePaseoClient = {
    workspaces: { list: async () => ({ entries: [{ id: "ws", workspaceDirectory: "C:/dev" }] }) },
    terminals: { create },
  };
  return { getClient: vi.fn(() => api), create };
}

describe("Windows display and Wake-on-LAN", () => {
  it("does not fall through to Wake-on-LAN after an online display error", async () => {
    const { getClient, create } = online("__PASEO_POWER_ERR__:Rejected");
    await expect(requestWindowsDisplay(pc.serverId, getClient)).resolves.toEqual({
      handled: true,
      error: "Rejected",
    });
    expect(create).toHaveBeenCalledOnce();
  });

  it("can request an online display without a LAN relay", async () => {
    const { getClient, create } = online("__PASEO_POWER_OK__");
    await expect(requestWindowsDisplay(pc.serverId, getClient)).resolves.toEqual({ handled: true });
    expect(getClient).toHaveBeenCalledWith(pc.serverId);
    expect(create).toHaveBeenCalledOnce();
    expect(wakeButtonKey(pc, "online")).toBe("wake.buttonDisplay");
  });

  it("uses Wake-on-LAN while disconnected and reacquires the client after reconnect", async () => {
    const { getClient, create } = online("__PASEO_POWER_OK__");
    getClient.mockImplementationOnce(() => {
      throw new Error("offline");
    });
    await expect(requestWindowsDisplay(pc.serverId, getClient)).resolves.toEqual({
      handled: false,
      error: "offline",
    });
    expect(create).not.toHaveBeenCalled();
    await expect(requestWindowsDisplay(pc.serverId, getClient)).resolves.toEqual({ handled: true });
    expect(create).toHaveBeenCalledOnce();
    expect(wakeButtonKey(pc, "offline")).toBe("wake.buttonShutdown");
    expect(wakeButtonKey({ ...pc, platform: "macos", wakeMode: "sleep" }, "online")).toBe(
      "wake.buttonSleep",
    );
    expect(wakeButtonKey({ ...pc, serverId: "" }, "online")).toBe("wake.buttonShutdown");
  });
});
