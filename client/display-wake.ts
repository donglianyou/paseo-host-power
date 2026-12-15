import type { LanPeer } from "../shared/contracts";
import { wakeWindowsDisplay, type RemotePaseoClient } from "../shared/remote-power";

export function wakeButtonKey(
  peer: Pick<LanPeer, "wakeMode" | "serverId" | "platform">,
  status?: string,
) {
  if (peer.platform === "windows" && peer.serverId && status === "online")
    return "wake.buttonDisplay";
  return peer.wakeMode === "shutdown" ? "wake.buttonShutdown" : "wake.buttonSleep";
}

type DisplayWakeResult = { handled: true; error?: string } | { handled: false; error: string };

export async function requestWindowsDisplay(
  serverId: string,
  getClient: (serverId: string) => RemotePaseoClient,
): Promise<DisplayWakeResult> {
  let target;
  try {
    target = getClient(serverId);
  } catch (error) {
    return { handled: false, error: error instanceof Error ? error.message : String(error) };
  }
  try {
    await wakeWindowsDisplay(target);
    return { handled: true };
  } catch (error) {
    // The PC is reachable. A LAN packet cannot resolve a display command failure.
    return { handled: true, error: error instanceof Error ? error.message : String(error) };
  }
}
