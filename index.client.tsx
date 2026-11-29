import {
  useTranslation,
  type PluginClientContext,
  type PluginSidebarItemProps,
} from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { messages } from "./client/messages";
import { PowerScreen, PowerSettingsScreen } from "./client/power-screen";

function PowerSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const { t } = useTranslation(messages);
  return (
    <SidebarRow
      icon="Power"
      label={t("title")}
      active={currentScreen?.screenId === "power-console"}
      onPress={() => openScreen({ screenId: "power-console" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  client.addScreen({
    id: "power-console",
    title: messages.message("title"),
    Component: PowerScreen,
  });

  client.addSidebarHeaderItem({
    id: "power-console",
    title: messages.message("title"),
    Component: PowerSidebarItem,
  });

  client.addSettingsScreen({
    id: "power-console",
    title: messages.message("title"),
    icon: "Power",
    Component: PowerSettingsScreen,
  });

  client.addCommandCenterItem({
    id: "open-host-power-console",
    title: messages.message("commandTitle"),
    icon: "Power",
    keywords: [
      "power-console",
      "host-power",
      "wol",
      "wake",
      "sleep",
      "shutdown",
      "reboot",
      "power",
      "电源",
      "开机",
      "关机",
      "睡眠",
      "唤醒",
    ],
    context: "global",
    onSelect({ openScreen }) {
      openScreen({ screenId: "power-console" });
    },
  });

  return () => {};
}
