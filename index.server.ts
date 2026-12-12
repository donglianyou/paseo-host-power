import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  deleteAliyunRouteRpc,
  executeAliyunRebootRpc,
  executeLocalPowerRpc,
  executeSshRebootRpc,
  getLocalInfoRpc,
  listAliyunRoutesRpc,
  listSshCandidatesRpc,
  powerSettings,
  probePeerRpc,
  saveAliyunRouteRpc,
  sendWolRpc,
  testAliyunRouteRpc,
  testSshRouteRpc,
} from "./shared/contracts";
import { AliyunPowerService } from "./server/aliyun-power";
import { probeLanPeer, sendWakeOnLan } from "./server/network";
import { LocalPowerService } from "./server/power";
import { discoverSshCandidates, SshPowerService } from "./server/ssh-power";

export default function contribute(server: PluginServerContext) {
  const settings = server.registerSettings(powerSettings);
  const powerService = new LocalPowerService({
    async allowMacShutdown() {
      const current = await settings.read();
      return current.status === "ready" && current.values.allowMacShutdown;
    },
  });
  const sshPowerService = new SshPowerService();
  const aliyunPowerService = new AliyunPowerService();

  server.handle(getLocalInfoRpc, async () => {
    return powerService.getLocalInfo();
  });

  server.handle(executeLocalPowerRpc, async (input) => {
    return powerService.executeLocal(input);
  });

  server.handle(sendWolRpc, async (input) => {
    await powerService.assertAvailable();
    return sendWakeOnLan({
      mac: input.mac,
      broadcast: input.broadcast,
      ip: input.ip,
      port: input.port,
      count: input.count,
    });
  });

  server.handle(probePeerRpc, async (input) => {
    await powerService.assertAvailable();
    return probeLanPeer(input.ip, input.port, input.timeoutMs);
  });

  server.handle(listSshCandidatesRpc, async () => {
    return discoverSshCandidates();
  });

  server.handle(testSshRouteRpc, async (input) => {
    return sshPowerService.testRoute(input);
  });

  server.handle(executeSshRebootRpc, async (input) => {
    return sshPowerService.executeReboot(input);
  });

  server.handle(listAliyunRoutesRpc, async () => {
    const routes = await aliyunPowerService.listRoutes();
    return { routes };
  });

  server.handle(saveAliyunRouteRpc, async (input) => {
    const route = await aliyunPowerService.saveRoute(input);
    return { route };
  });

  server.handle(deleteAliyunRouteRpc, async (input) => {
    const deleted = await aliyunPowerService.deleteRoute(input.serverId);
    return { deleted };
  });

  server.handle(testAliyunRouteRpc, async (input) => {
    return aliyunPowerService.testRoute(input);
  });

  server.handle(executeAliyunRebootRpc, async (input) => {
    return aliyunPowerService.executeReboot(input);
  });

  return () => {};
}
