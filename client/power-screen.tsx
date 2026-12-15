import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { getPaseoClient, useHosts, useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import {
  copyText,
  Icon,
  Loading,
  Modal,
  ScrollView,
  SettingsAction,
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, Text, View } from "react-native";
import {
  executeLocalPowerRpc,
  getLocalInfoRpc,
  powerSettings,
  probePeerRpc,
  sendWolRpc,
  type LanPeer,
  type LocalPowerInfo,
  type PowerAction,
} from "../shared/contracts";
import {
  RemotePowerGuard,
  activeWorkspace,
  executeRemotePower,
  isCloudHostLabel,
  remotePowerActions,
} from "../shared/remote-power";
import {
  inspectRemoteLanHost,
  pickOnlineLanRelayHost,
  probeRemotePeerViaHost,
  sendRemoteWolViaHost,
} from "../shared/remote-lan";
import { requestWindowsDisplay, wakeButtonKey } from "./display-wake";
import { messages } from "./messages";
import { PeerModal } from "./peer-modal";
import {
  ActionButton,
  CompactLayout,
  MetaChip,
  NoticeBox,
  StatusPill,
  SurfaceCard,
  type Tone,
} from "./ui-kit";

const remotePower = new RemotePowerGuard();

const styles = StyleSheet.create({
  root: {
    flex: 1,
  },
  scrollContent: {
    flexGrow: 1,
    alignItems: "center",
  },
  column: {
    width: "100%",
    maxWidth: 780,
    gap: 16,
  },
  sectionHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 10,
    flexWrap: "wrap",
  },
  titleRow: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flexShrink: 1,
  },
  title: {
    minWidth: 0,
    maxWidth: "100%",
    flexShrink: 1,
    fontSize: 16,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 12,
    lineHeight: 18,
  },
  chipsRow: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  actionsRow: {
    maxWidth: "100%",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    alignItems: "center",
  },
  peerCard: {
    borderRadius: 10,
    borderWidth: 1,
    padding: 12,
    gap: 10,
  },
  peerHeader: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  peerTitle: {
    minWidth: 0,
    maxWidth: "100%",
    flexShrink: 1,
    fontSize: 14,
    fontWeight: "600",
  },
  logEntry: {
    fontSize: 12,
    lineHeight: 18,
  },
  modalText: {
    fontSize: 13,
    lineHeight: 20,
  },
  modalFooter: {
    flexWrap: "wrap",
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 8,
  },
});

interface ActivityEntry {
  id: string;
  time: string;
  tone: Tone;
  text: string;
}

interface ProbeSnapshot {
  tcpReachable: boolean;
  healthOk: boolean;
  latencyMs: number | null;
  checkedAt: string;
  error?: string;
}

interface PendingPowerConfirmation {
  kind: "local" | "remote";
  serverId: string;
  label: string;
  action: PowerAction;
}

const powerActions: readonly PowerAction[] = ["sleep", "reboot", "shutdown"];
const powerActionIcons = { sleep: "Moon", reboot: "RotateCw", shutdown: "Power" } as const;

function nowTimeLabel(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

type PowerTranslate = ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"];

function hostStatusBadge(t: PowerTranslate, status?: string): { label: string; tone: Tone } {
  switch (status) {
    case "online":
      return { label: t("status.online"), tone: "success" };
    case "connecting":
      return { label: t("status.connecting"), tone: "warning" };
    case "error":
      return { label: t("status.error"), tone: "danger" };
    case "offline":
    case "idle":
      return { label: t("status.offline"), tone: "muted" };
    default:
      return { label: t("status.unlinked"), tone: "muted" };
  }
}

function formatUptime(t: PowerTranslate, seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return t("uptime.daysHours", { days, hours });
  if (hours > 0) return t("uptime.hoursMinutes", { hours, minutes });
  return t("uptime.minutes", { minutes });
}

function useLocalPowerInfo(hostId: string) {
  const getLocalInfo = useRpc(getLocalInfoRpc);
  const latestRequest = useRef(0);
  const [result, setResult] = useState<{
    hostId: string;
    info: LocalPowerInfo | null;
    error: string | null;
    loading: boolean;
  } | null>(null);

  const loadLocal = useCallback(async () => {
    const request = ++latestRequest.current;
    setResult((previous) => ({
      hostId,
      info: previous?.hostId === hostId ? previous.info : null,
      error: null,
      loading: true,
    }));
    try {
      const info = await getLocalInfo({});
      if (request === latestRequest.current) {
        setResult({ hostId, info, error: null, loading: false });
      }
    } catch (error) {
      if (request === latestRequest.current) {
        setResult({
          hostId,
          info: null,
          error: error instanceof Error ? error.message : String(error),
          loading: false,
        });
      }
    }
  }, [getLocalInfo, hostId]);

  useEffect(() => {
    void loadLocal();
    return () => {
      latestRequest.current += 1;
    };
  }, [loadLocal]);

  const current = result?.hostId === hostId ? result : null;
  return {
    localInfo: current?.info ?? null,
    localError: current?.error ?? null,
    loadingLocal: current?.loading ?? true,
    loadLocal,
  };
}

export function PowerScreen({ theme, host, layout }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const toast = useToast();
  const knownHosts = useHosts();
  const settings = useSettings(powerSettings);

  const { localInfo, localError, loadingLocal, loadLocal } = useLocalPowerInfo(host.id);
  const executeLocal = useRpc(executeLocalPowerRpc);
  const sendWol = useRpc(sendWolRpc);
  const probePeer = useRpc(probePeerRpc);

  const [pendingConfirmation, setPendingConfirmation] = useState<PendingPowerConfirmation | null>(
    null,
  );
  const [executing, setExecuting] = useState<PendingPowerConfirmation | null>(null);
  const submittingPower = useRef(false);

  const [wakingPeerId, setWakingPeerId] = useState<string | null>(null);
  const [probingPeerId, setProbingPeerId] = useState<string | null>(null);
  const [registeringRemoteId, setRegisteringRemoteId] = useState<string | null>(null);
  const [probes, setProbes] = useState<Record<string, ProbeSnapshot>>({});

  const [modalOpen, setModalOpen] = useState(false);
  const [editingPeer, setEditingPeer] = useState<LanPeer | null>(null);
  const [logs, setLogs] = useState<ActivityEntry[]>([]);

  const wakes = useRef(new Map<string, symbol>());
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      wakes.current.clear();
    };
  }, []);

  const appendLog = useCallback((tone: Tone, text: string) => {
    setLogs((prev) => [
      {
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        time: nowTimeLabel(),
        tone,
        text,
      },
      ...prev.slice(0, 14),
    ]);
  }, []);

  const peers = settings.status === "ready" ? settings.values.peers : [];
  const defaultDelay = settings.status === "ready" ? settings.values.defaultDelaySeconds : 3;
  const allowMacShutdown = settings.status === "ready" ? settings.values.allowMacShutdown : false;

  const isCurrentHostRegistered = useMemo(() => {
    const recMac = localInfo?.recommendedInterface?.mac;
    return peers.some(
      (peer) =>
        (peer.serverId && peer.serverId === host.id) ||
        (recMac && peer.mac.toUpperCase() === recMac.toUpperCase()),
    );
  }, [peers, host.id, localInfo]);

  const savePeers = useCallback(
    async (nextPeers: LanPeer[]) => {
      if (settings.status !== "ready") {
        toast.error(t("peers.settingsNotReady"));
        return false;
      }
      const ok = await settings.save(
        {
          ...settings.values,
          peers: nextPeers,
        },
        settings.revision,
      );
      if (!ok) {
        toast.error(settings.saveError ?? t("peers.saveFailed"));
      }
      return ok;
    },
    [settings, toast, t],
  );

  const handleRegisterCurrentHost = useCallback(async () => {
    if (!localInfo?.recommendedInterface) {
      toast.error(t("peers.noLanMac"));
      return;
    }
    const iface = localInfo.recommendedInterface;
    const nextPeer: LanPeer = {
      id: `host_${host.id}`,
      label: host.label || localInfo.hostname,
      serverId: host.id,
      mac: iface.mac,
      ip: iface.ip,
      broadcast: iface.broadcast,
      wolPort: 9,
      paseoPort: 6767,
      platform: localInfo.platform,
      wakeMode: localInfo.platform === "macos" ? "sleep" : "shutdown",
      notes: `${iface.hardwareLabel ?? iface.name} (${t(`interfaceKind.${iface.kind}`)})`,
    };
    const filtered = peers.filter(
      (p) => p.serverId !== host.id && p.mac.toUpperCase() !== iface.mac.toUpperCase(),
    );
    const ok = await savePeers([nextPeer, ...filtered]);
    if (ok) {
      toast.show(t("peers.registeredToast", { label: nextPeer.label, mac: iface.mac }), { variant: "success" });
      appendLog("success", t("peers.registeredLog", { label: nextPeer.label, mac: iface.mac, ip: iface.ip }));
    }
  }, [localInfo, host, peers, savePeers, toast, appendLog, t]);

  const handleSavePeer = useCallback(
    async (peer: LanPeer) => {
      const exists = peers.some((item) => item.id === peer.id);
      const next = exists
        ? peers.map((item) => (item.id === peer.id ? peer : item))
        : [...peers, peer];
      const ok = await savePeers(next);
      if (ok) {
        setModalOpen(false);
        setEditingPeer(null);
        toast.show(t("peers.savedToast", { label: peer.label }), { variant: "success" });
        appendLog("success", t("peers.savedLog", { label: peer.label, mac: peer.mac }));
      }
    },
    [peers, savePeers, toast, appendLog, t],
  );

  const handleRegisterRemoteHost = useCallback(
    async (target: { serverId: string; label: string }) => {
      setRegisteringRemoteId(target.serverId);
      try {
        const info = await inspectRemoteLanHost(getPaseoClient(target.serverId), target);
        const nextPeer: LanPeer = {
          id: `host_${target.serverId}`,
          label: target.label || info.hostname,
          serverId: target.serverId,
          mac: info.mac,
          ip: info.ip,
          broadcast: info.broadcast,
          wolPort: 9,
          paseoPort: 6767,
          platform: info.platform,
          wakeMode: info.platform === "macos" ? "sleep" : "shutdown",
          notes: `${info.ifaceName} (${info.hostname})`,
        };
        const filtered = peers.filter(
          (p) => p.serverId !== target.serverId && p.mac.toUpperCase() !== info.mac.toUpperCase(),
        );
        const ok = await savePeers([nextPeer, ...filtered]);
        if (ok) {
          toast.show(t("peers.registeredToast", { label: nextPeer.label, mac: info.mac }), {
            variant: "success",
          });
          appendLog(
            "success",
            t("peers.registeredLog", { label: nextPeer.label, mac: info.mac, ip: info.ip }),
          );
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("probe.toastFailed", { error: msg }));
        appendLog("danger", t("probe.logFailed", { label: target.label, error: msg }));
      } finally {
        if (mountedRef.current) setRegisteringRemoteId(null);
      }
    },
    [peers, savePeers, toast, appendLog, t],
  );

  const handleDeletePeer = useCallback(
    async (peer: LanPeer) => {
      const ok = await savePeers(peers.filter((item) => item.id !== peer.id));
      if (ok) {
        toast.show(t("peers.deletedToast", { label: peer.label }), { variant: "info" });
        appendLog("muted", t("peers.deletedLog", { label: peer.label }));
      }
    },
    [peers, savePeers, toast, appendLog, t],
  );

  const remoteHosts = knownHosts
    .filter((target) => target.serverId !== host.id)
    .map((target) => {
      const peer = peers.find((entry) => entry.serverId === target.serverId);
      return { ...target, peer, actions: remotePowerActions(target.label, peer, allowMacShutdown) };
    });
  const localCloud = localInfo?.environment === "cloud" || isCloudHostLabel(host.label);
  const localOnline = knownHosts.some(
    (target) => target.serverId === host.id && target.status === "online",
  );
  const localActions = powerActions.filter(
    (action) =>
      localInfo?.capabilities[action] &&
      (!localCloud || action === "reboot") &&
      (action !== "shutdown" || localInfo.platform !== "macos" || allowMacShutdown),
  );
  const canSendLocalLan = localInfo?.environment === "physical" && !localCloud;
  const lanPeers = peers.filter((peer) => {
    const target = knownHosts.find((entry) => entry.serverId === peer.serverId);
    return !isCloudHostLabel(peer.label) && !(target && isCloudHostLabel(target.label));
  });
  const defaultLanRelayHost = useMemo(
    () => (canSendLocalLan ? null : pickOnlineLanRelayHost(knownHosts, lanPeers, host.id)),
    [canSendLocalLan, knownHosts, lanPeers, host.id],
  );
  const confirmedRemote =
    pendingConfirmation?.kind === "remote"
      ? remoteHosts.find((target) => target.serverId === pendingConfirmation.serverId)
      : undefined;
  const canConfirmPower =
    settings.status === "ready" &&
    pendingConfirmation &&
    (pendingConfirmation.kind === "remote"
      ? confirmedRemote?.status === "online" &&
        confirmedRemote.label === pendingConfirmation.label &&
        confirmedRemote.actions.includes(pendingConfirmation.action)
      : pendingConfirmation.serverId === host.id &&
        pendingConfirmation.label === host.label &&
        localOnline &&
        localActions.includes(pendingConfirmation.action));

  async function handleConfirmPower() {
    if (!pendingConfirmation || !canConfirmPower || submittingPower.current) return;
    const { action, label, kind, serverId } = pendingConfirmation;
    const actionName = t(`actions.${action}`);
    submittingPower.current = true;
    setExecuting(pendingConfirmation);
    setPendingConfirmation(null);
    try {
      if (kind === "local") {
        const result = await executeLocal({
          action,
          delaySeconds: defaultDelay,
          confirmed: true,
          requestId: `pwr_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        });
        const message = t(
          result.status === "deduplicated" ? "power.localDeduplicated" : "power.localScheduled",
          { action: actionName, seconds: result.delaySeconds },
        );
        toast.show(message, { variant: "success" });
        appendLog("warning", t("power.localLog", { label, message, method: result.method }));
      } else if (confirmedRemote) {
        await remotePower.submit(serverId, defaultDelay, () =>
          executeRemotePower(
            getPaseoClient(serverId),
            confirmedRemote,
            confirmedRemote.peer,
            action,
            defaultDelay,
            allowMacShutdown,
          ),
        );
        const message = t("power.remoteSubmitted", { label, action: actionName });
        toast.show(message, { variant: "info" });
        appendLog("warning", message);
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      toast.error(t("power.failedToast", { label, action: actionName, error: msg }));
      appendLog("danger", t("power.failedLog", { label, action: actionName, error: msg }));
    } finally {
      submittingPower.current = false;
      if (mountedRef.current) setExecuting(null);
    }
  }

  const handleProbePeer = useCallback(
    async (peer: LanPeer, silent = false) => {
      if (!peer.ip) {
        if (!silent) toast.error(t("probe.missingIp"));
        return null;
      }
      if (!silent) setProbingPeerId(peer.id);
      try {
        let res: {
          tcpReachable: boolean;
          healthOk: boolean;
          latencyMs: number | null;
          error?: string;
        };
        if (canSendLocalLan) {
          res = await probePeer({
            ip: peer.ip,
            port: peer.paseoPort,
            timeoutMs: 1500,
          });
        } else {
          const relay = pickOnlineLanRelayHost(knownHosts, lanPeers, host.id, peer);
          if (!relay) {
            throw new Error(t("wol.noLanRelayHost"));
          }
          res = await probeRemotePeerViaHost(getPaseoClient(relay.serverId), relay, {
            ip: peer.ip,
            port: peer.paseoPort,
            timeoutMs: 1500,
          });
        }
        if (mountedRef.current) {
          setProbes((prev) => ({
            ...prev,
            [peer.id]: {
              tcpReachable: res.tcpReachable,
              healthOk: res.healthOk,
              latencyMs: res.latencyMs,
              checkedAt: nowTimeLabel(),
              error: res.error,
            },
          }));
        }
        if (!silent) {
          const target = { label: peer.label, ip: peer.ip, port: peer.paseoPort };
          const latency = { ...target, ms: res.latencyMs ?? "?" };
          if (res.healthOk) {
            toast.show(t("probe.toastHealthOk", latency), {
              variant: "success",
            });
            appendLog(
              "success",
              t("probe.logHealthOk", latency),
            );
          } else if (res.tcpReachable) {
            toast.show(t("probe.toastTcpOnly", latency), { variant: "info" });
            appendLog("accent", t("probe.logTcpOnly", target));
          } else {
            toast.show(t("probe.toastOffline", target), { variant: "warning" });
            appendLog("muted", t("probe.logOffline", target));
          }
        }
        return res;
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (!silent) {
          toast.error(t("probe.toastFailed", { error: msg }));
          appendLog("danger", t("probe.logFailed", { label: peer.label, error: msg }));
        }
        return null;
      } finally {
        if (!silent && mountedRef.current) setProbingPeerId(null);
      }
    },
    [canSendLocalLan, knownHosts, lanPeers, host.id, probePeer, toast, appendLog, t],
  );

  const handleSendWol = useCallback(
    async (peer: LanPeer) => {
      const wake = Symbol();
      wakes.current.set(peer.id, wake);
      const active = () => mountedRef.current && wakes.current.get(peer.id) === wake;
      setWakingPeerId(peer.id);
      const windowsHostId = peer.platform === "windows" ? peer.serverId : "";
      let displayError = "";
      const requestDisplay = async () => {
        const result = await requestWindowsDisplay(windowsHostId, getPaseoClient);
        if (!result.handled) {
          displayError = result.error;
          return false;
        }
        if (active()) {
          if (result.error !== undefined) {
            const message = t("wol.displayFailed", { label: peer.label, error: result.error });
            appendLog("warning", message);
            toast.error(message);
          } else {
            const message = t("wol.displayRequested", { label: peer.label });
            appendLog("success", message);
            toast.show(message, { variant: "success" });
          }
        }
        return true;
      };
      let senderLabel = host.label;
      try {
        // Online PCs can wake their displays without a LAN relay.
        if (windowsHostId && (await requestDisplay())) return;
        if (!active()) return;
        let res: {
          mac: string;
          packetsSent: number;
          targets: string[];
          boundInterfaces: string[];
        };
        if (canSendLocalLan) {
          res = await sendWol({
            mac: peer.mac,
            broadcast: peer.broadcast || undefined,
            ip: peer.ip || undefined,
            port: peer.wolPort,
            count: 3,
            targetLabel: peer.label,
          });
        } else {
          const relay = pickOnlineLanRelayHost(knownHosts, lanPeers, host.id, peer);
          if (!relay) {
            throw new Error(t("wol.noLanRelayHost"));
          }
          senderLabel = relay.label;
          res = await sendRemoteWolViaHost(getPaseoClient(relay.serverId), relay, {
            mac: peer.mac,
            broadcast: peer.broadcast || undefined,
            ip: peer.ip || undefined,
            port: peer.wolPort,
            count: 3,
          });
        }
        toast.show(t("wol.sentToast", { host: senderLabel, label: peer.label }), { variant: "info" });
        appendLog(
          "success",
          t("wol.sentLog", {
            host: senderLabel,
            label: peer.label,
            count: res.packetsSent,
            mac: res.mac,
            targets: res.targets.join(", "),
            interfaces: res.boundInterfaces.slice(0, 2).join(", "),
          }),
        );

        const macHostId =
          peer.platform === "macos" && peer.wakeMode === "sleep" ? peer.serverId : "";
        if (peer.ip || macHostId || windowsHostId) {
          void (async () => {
            let healthPending = Boolean(peer.ip);
            let displayPending = Boolean(windowsHostId);
            let macWakePending = Boolean(macHostId);
            let macWakeError = "";
            // Try immediately for an online Mac in DarkWake, then retry while the daemon reconnects.
            for (const waitMs of [
              0, 4_000, 6_000, 8_000, 10_000, 12_000, 15_000, 20_000, 20_000, 20_000,
            ]) {
              if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
              if (!active()) return;
              if (displayPending && waitMs) {
                displayPending = !(await requestDisplay());
              }
              if (macWakePending) {
                try {
                  const target = getPaseoClient(macHostId);
                  const { workspace, windows } = await activeWorkspace(target);
                  if (!active()) return;
                  if (windows) throw new Error(t("wol.macWakeNoWorkspace"));
                  // A network wake can leave the Mac running with its display and UI asleep.
                  await target.terminals.create({
                    workspaceId: workspace.id,
                    name: t("wol.macWakeTerminalName"),
                    command: "/usr/bin/caffeinate",
                    args: ["-u", "-t", "5"],
                  });
                  macWakePending = false;
                  if (active()) {
                    appendLog("success", t("wol.macWakeSuccess", { label: peer.label }));
                    toast.show(t("wol.macWakeSuccess", { label: peer.label }), { variant: "success" });
                  }
                } catch (error) {
                  macWakeError = error instanceof Error ? error.message : String(error);
                }
              }
              if (healthPending && waitMs && active()) {
                const check = await handleProbePeer(peer, true);
                if (!active()) return;
                if (check?.healthOk) {
                  healthPending = false;
                  appendLog(
                    "success",
                    t("wol.autoCheckPassedLog", {
                      label: peer.label,
                      ip: peer.ip,
                      port: peer.paseoPort,
                      ms: check.latencyMs ?? "?",
                    }),
                  );
                  toast.show(t("wol.autoCheckPassedToast", { label: peer.label }), { variant: "success" });
                }
              }
              if (!healthPending && !macWakePending && !displayPending) return;
            }
            if (!active()) return;
            if (healthPending)
              appendLog("warning", t("wol.autoCheckUnconfirmed", { label: peer.label }));
            if (displayPending) {
              appendLog(
                "warning",
                t("wol.displayFailed", { label: peer.label, error: displayError }),
              );
            }
            if (macWakePending) {
              appendLog("warning", t("wol.macWakeFailed", { label: peer.label, error: macWakeError }));
            }
          })();
        }
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        toast.error(t("wol.failedToast", { error: msg }));
        appendLog("danger", t("wol.failedLog", { host: senderLabel, label: peer.label, error: msg }));
      } finally {
        if (mountedRef.current) setWakingPeerId(null);
      }
    },
    [canSendLocalLan, knownHosts, lanPeers, host.id, sendWol, host.label, toast, appendLog, handleProbePeer, t],
  );

  const hostStatusMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of knownHosts) map.set(h.serverId, h.status);
    return map;
  }, [knownHosts]);

  const [narrow, setNarrow] = useState(false);
  const compact = layout.compact || narrow;
  const padding = compact ? 10 : 20;
  const isMacHost = localInfo?.platform === "macos";

  const localErrorMessage =
    localError ? t("capabilities.readLocalError", { error: localError }) : null;
  const shutdownNoteCode = localInfo?.capabilities.shutdownNoteCode;
  const shutdownNote =
    shutdownNoteCode === "mac_no_wol"
      ? t("capabilities.macNoWol")
      : shutdownNoteCode === "mac_no_wol_sudo"
        ? t("capabilities.macNoWolSudo")
        : localInfo?.capabilities.shutdownNote;

  const content = (
    <View
      style={[styles.root, { backgroundColor: theme.colors.surface0 }]}
      onLayout={({ nativeEvent }) => setNarrow(nativeEvent.layout.width < 500)}
    >
      <ScrollView style={styles.root} contentContainerStyle={[styles.scrollContent, { padding }]}>
        <View style={[styles.column, compact && { gap: 12 }]}>
          {remoteHosts.length > 0 && (
            <SurfaceCard theme={theme}>
              <Text style={[styles.title, { color: theme.colors.foreground }]}>{t("sections.remoteHosts")}</Text>
              {remoteHosts.map((target) => {
                const badge = hostStatusBadge(t, target.status);
                return (
                  <View
                    key={target.serverId}
                    style={[
                      styles.peerCard,
                      compact && { padding: 10 },
                      { borderColor: theme.colors.border },
                    ]}
                  >
                    <View style={styles.peerHeader}>
                      <Text style={[styles.peerTitle, { color: theme.colors.foreground }]}>
                        {target.label}
                      </Text>
                      <StatusPill label={badge.label} tone={badge.tone} theme={theme} />
                    </View>
                    <View style={styles.actionsRow}>
                      {target.actions.map((action) => (
                        <ActionButton
                          grid
                          key={action}
                          label={t(`actions.${action}`)}
                          icon={powerActionIcons[action]}
                          variant={action === "shutdown" ? "danger" : "outline"}
                          theme={theme}
                          loading={
                            executing?.serverId === target.serverId && executing.action === action
                          }
                          disabled={
                            settings.status !== "ready" ||
                            target.status !== "online" ||
                            executing !== null
                          }
                          onPress={() =>
                            setPendingConfirmation({
                              kind: "remote",
                              serverId: target.serverId,
                              label: target.label,
                              action,
                            })
                          }
                        />
                      ))}
                      {!target.peer &&
                      target.status === "online" &&
                      !isCloudHostLabel(target.label) ? (
                        <ActionButton
                          grid
                          label={t("wake.registerRemoteHost")}
                          icon="Plus"
                          variant="ghost"
                          size="sm"
                          theme={theme}
                          loading={registeringRemoteId === target.serverId}
                          disabled={settings.status !== "ready" || settings.saving || registeringRemoteId !== null}
                          onPress={() => {
                            void handleRegisterRemoteHost(target);
                          }}
                        />
                      ) : null}
                    </View>
                  </View>
                );
              })}
            </SurfaceCard>
          )}

          {!localInfo ? (
            <SurfaceCard theme={theme}>
              {localErrorMessage ? (
                <NoticeBox
                  tone="danger"
                  icon="AlertTriangle"
                  text={localErrorMessage}
                  theme={theme}
                />
              ) : (
                <Loading />
              )}
              {localError && (
                <ActionButton
                  label={t("common.retry")}
                  icon="RefreshCw"
                  variant="ghost"
                  theme={theme}
                  onPress={() => void loadLocal()}
                />
              )}
            </SurfaceCard>
          ) : (
            <SurfaceCard theme={theme}>
              <View style={styles.sectionHeader}>
                <View style={styles.titleRow}>
                  <Icon name="Power" size={18} color={theme.colors.accent} />
                  <Text style={[styles.title, { color: theme.colors.foreground }]}>
                    {t("sections.controllerHost", { host: host.label })}
                  </Text>
                </View>
                <View style={styles.actionsRow}>
                  <StatusPill
                    label={t(localOnline ? "status.localOnline" : "status.localDisconnected")}
                    tone={localOnline ? "success" : "muted"}
                    theme={theme}
                  />
                  <ActionButton
                    label={t("common.refresh")}
                    icon="RefreshCw"
                    variant="ghost"
                    theme={theme}
                    disabled={loadingLocal}
                    onPress={() => {
                      void loadLocal();
                    }}
                  />
                </View>
              </View>

              <View style={styles.chipsRow}>
                <MetaChip
                  icon="Cpu"
                  label={`${t(`platform.${localInfo.platform}`)} · ${localInfo.arch}`}
                  theme={theme}
                />
                <MetaChip
                  icon="Clock"
                  label={t("uptime.running", { uptime: formatUptime(t, localInfo.uptimeSeconds) })}
                  theme={theme}
                />
                {canSendLocalLan && localInfo.recommendedInterface ? (
                  <>
                    <MetaChip
                      icon="Network"
                      label={`${localInfo.recommendedInterface.ip} (${localInfo.recommendedInterface.hardwareLabel ?? localInfo.recommendedInterface.name})`}
                      theme={theme}
                    />
                    <MetaChip
                      icon="Hash"
                      label={`MAC ${localInfo.recommendedInterface.mac}`}
                      theme={theme}
                    />
                  </>
                ) : null}
              </View>

              {localInfo.blockedReason ? (
                <NoticeBox
                  tone="warning"
                  icon="Info"
                  text={t("capabilities.containerRemoteOnly")}
                  theme={theme}
                />
              ) : null}

              {canSendLocalLan && localInfo.macPmset ? (
                <View style={styles.chipsRow}>
                  <StatusPill
                    label={
                      localInfo.macPmset.womp === 1
                        ? t("pmset.wompEnabled")
                        : t("pmset.wompDisabled", { value: localInfo.macPmset.womp ?? "?" })
                    }
                    tone={localInfo.macPmset.womp === 1 ? "success" : "warning"}
                    theme={theme}
                  />
                  <MetaChip
                    label={localInfo.macPmset.sleep === 0
                        ? t("pmset.autoSleepNever")
                        : t("pmset.autoSleepMinutes", { value: localInfo.macPmset.sleep ?? "?" })}
                    theme={theme}
                  />
                  <MetaChip
                    label={t("pmset.standby", { value: localInfo.macPmset.standby ?? "?" })}
                    theme={theme}
                  />
                  <MetaChip
                    label={t("pmset.tcpkeepalive", { value: localInfo.macPmset.tcpkeepalive ?? "?" })}
                    theme={theme}
                  />
                </View>
              ) : null}

              {canSendLocalLan && isMacHost && localInfo.macPmset?.womp !== 1 ? (
                <NoticeBox
                  tone="warning"
                  icon="AlertTriangle"
                  text={t("pmset.wompWarning")}
                  theme={theme}
                />
              ) : null}

              {!localCloud && shutdownNote ? (
                <NoticeBox
                  tone="muted"
                  icon="Info"
                  text={shutdownNote}
                  theme={theme}
                />
              ) : null}

              <View style={styles.actionsRow}>
                {localActions.map((action) => (
                  <ActionButton
                    grid
                    key={action}
                    label={t(`actions.${action}`)}
                    icon={powerActionIcons[action]}
                    variant={action === "shutdown" ? "danger" : "outline"}
                    size="md"
                    theme={theme}
                    loading={executing?.serverId === host.id && executing.action === action}
                    disabled={settings.status !== "ready" || !localOnline || executing !== null}
                    onPress={() =>
                      setPendingConfirmation({
                        kind: "local",
                        serverId: host.id,
                        label: host.label,
                        action,
                      })
                    }
                  />
                ))}
                {canSendLocalLan && !isCurrentHostRegistered && localInfo.recommendedInterface ? (
                  <ActionButton
                    grid
                    label={t("capabilities.registerCurrentHost")}
                    icon="Plus"
                    variant="ghost"
                    size="sm"
                    theme={theme}
                    disabled={settings.saving}
                    onPress={() => {
                      void handleRegisterCurrentHost();
                    }}
                  />
                ) : null}
                {canSendLocalLan && isMacHost && localInfo.macPmset?.womp !== 1 ? (
                  <ActionButton
                    grid
                    label={t("pmset.copyWompCommand")}
                    icon="Copy"
                    variant="ghost"
                    size="sm"
                    theme={theme}
                    onPress={() => {
                      void copyText("sudo pmset -a womp 1").then(() =>
                        toast.show(t("pmset.copiedWompCommand"), { variant: "info" }),
                      );
                    }}
                  />
                ) : null}
              </View>
            </SurfaceCard>
          )}

          {(localInfo || lanPeers.length > 0) && (
            <SurfaceCard theme={theme}>
              <View style={styles.sectionHeader}>
                <View style={styles.titleRow}>
                  <Icon name="Wifi" size={18} color={theme.colors.accent} />
                  <Text style={[styles.title, { color: theme.colors.foreground }]}>
                    {t("sections.lanWol")}
                  </Text>
                </View>
                <ActionButton
                  label={t("wake.addDevice")}
                  icon="Plus"
                  variant="primary"
                  size="sm"
                  theme={theme}
                  disabled={settings.status !== "ready"}
                  onPress={() => {
                    setEditingPeer(null);
                    setModalOpen(true);
                  }}
                />
              </View>

              <Text style={[styles.subtitle, { color: theme.colors.foregroundMuted }]}>
                {canSendLocalLan
                  ? t("sections.lanWolSubtitle", { host: host.label })
                  : defaultLanRelayHost
                    ? t("sections.lanWolRelaySubtitle", { relay: defaultLanRelayHost.label })
                    : t("sections.lanWolNoRelay")}
              </Text>

              {settings.status === "loading" ? (
                <Loading />
              ) : settings.status !== "ready" ? (
                <NoticeBox
                  tone="danger"
                  icon="AlertTriangle"
                  text={t("wake.readPeersError", { error: settings.error })}
                  theme={theme}
                />
              ) : lanPeers.length === 0 ? (
                <NoticeBox
                  tone="muted"
                  icon="Server"
                  text={t("wake.emptyPeers")}
                  theme={theme}
                />
              ) : (
                lanPeers.map((peer) => {
                  const isSelf = Boolean(
                    (peer.serverId && peer.serverId === host.id) ||
                    (localInfo?.recommendedInterface &&
                      peer.mac.toUpperCase() === localInfo.recommendedInterface.mac.toUpperCase()),
                  );
                  const liveStatus = peer.serverId ? hostStatusMap.get(peer.serverId) : undefined;
                  const badge = isSelf
                    ? { label: t("status.currentHost"), tone: "accent" as Tone }
                    : hostStatusBadge(t, liveStatus);
                  const probe = probes[peer.id];

                  return (
                    <View
                      key={peer.id}
                      style={[
                        styles.peerCard,
                        compact && { padding: 10 },
                        {
                          backgroundColor: theme.colors.surface0,
                          borderColor: theme.colors.border,
                        },
                      ]}
                    >
                      <View style={styles.peerHeader}>
                        <View style={styles.titleRow}>
                          <Icon
                            name={peer.platform === "macos" ? "Laptop" : "Monitor"}
                            size={15}
                            color={theme.colors.foreground}
                          />
                          <Text style={[styles.peerTitle, { color: theme.colors.foreground }]}>
                            {peer.label}
                          </Text>
                        </View>
                        <View style={styles.chipsRow}>
                          <StatusPill label={badge.label} tone={badge.tone} theme={theme} />
                          <StatusPill
                            label={t(peer.wakeMode === "shutdown" ? "wake.fromShutdown" : "wake.fromSleep")}
                            tone={peer.wakeMode === "shutdown" ? "success" : "warning"}
                            dot={false}
                            theme={theme}
                          />
                        </View>
                      </View>

                      <View style={styles.chipsRow}>
                        <MetaChip icon="Hash" label={peer.mac} theme={theme} />
                        {peer.ip ? (
                          <MetaChip
                            icon="Network"
                            label={`${peer.ip}:${peer.paseoPort}`}
                            theme={theme}
                          />
                        ) : null}
                        <MetaChip
                          icon="Radio"
                          label={t("wake.broadcastChip", { broadcast: peer.broadcast, port: peer.wolPort })}
                          theme={theme}
                        />
                        {peer.notes ? <MetaChip label={peer.notes} theme={theme} /> : null}
                      </View>

                      {probe ? (
                        <Text
                          style={[
                            styles.subtitle,
                            {
                              color: probe.healthOk
                                ? theme.colors.statusSuccess
                                : probe.tcpReachable
                                  ? theme.colors.statusWarning
                                  : theme.colors.foregroundMuted,
                            },
                          ]}
                        >
                          {t("probe.prefix", { time: probe.checkedAt })}{" "}
                          {probe.healthOk
                            ? t("probe.healthOk", { ms: probe.latencyMs ?? "?" })
                            : probe.tcpReachable
                              ? t("probe.tcpOnly", { ms: probe.latencyMs ?? "?" })
                              : (probe.error ?? t("probe.offline"))}
                        </Text>
                      ) : null}

                      <View style={styles.actionsRow}>
                        {!isSelf ? (
                          <ActionButton
                            grid
                            label={t(wakeButtonKey(peer, liveStatus))}
                            icon="Zap"
                            variant="primary"
                            size="sm"
                            theme={theme}
                            loading={wakingPeerId === peer.id}
                            disabled={wakingPeerId !== null}
                            onPress={() => {
                              void handleSendWol(peer);
                            }}
                          />
                        ) : null}
                        {peer.ip ? (
                          <ActionButton
                            grid
                            label={t("wake.probeButton")}
                            icon="Activity"
                            variant="outline"
                            size="sm"
                            theme={theme}
                            loading={probingPeerId === peer.id}
                            disabled={probingPeerId !== null}
                            onPress={() => {
                              void handleProbePeer(peer);
                            }}
                          />
                        ) : null}
                        <ActionButton
                          grid
                          label={t("common.edit")}
                          icon="Pencil"
                          variant="ghost"
                          size="sm"
                          theme={theme}
                          onPress={() => {
                            setEditingPeer(peer);
                            setModalOpen(true);
                          }}
                        />
                        <ActionButton
                          grid
                          label={t("common.delete")}
                          icon="Trash2"
                          variant="ghost"
                          size="sm"
                          theme={theme}
                          disabled={settings.saving}
                          onPress={() => {
                            void handleDeletePeer(peer);
                          }}
                        />
                      </View>
                    </View>
                  );
                })
              )}
            </SurfaceCard>
          )}

          {logs.length > 0 ? (
            <SurfaceCard theme={theme}>
              <View style={styles.sectionHeader}>
                <View style={styles.titleRow}>
                  <Icon name="Terminal" size={16} color={theme.colors.foregroundMuted} />
                  <Text style={[styles.title, { color: theme.colors.foreground }]}>{t("sections.activityLog")}</Text>
                </View>
                <ActionButton
                  label={t("common.clear")}
                  variant="ghost"
                  size="sm"
                  theme={theme}
                  onPress={() => setLogs([])}
                />
              </View>
              {logs.map((item) => (
                <Text
                  key={item.id}
                  style={[
                    styles.logEntry,
                    {
                      color:
                        item.tone === "danger"
                          ? theme.colors.statusDanger
                          : item.tone === "success"
                            ? theme.colors.statusSuccess
                            : item.tone === "warning"
                              ? theme.colors.statusWarning
                              : theme.colors.foregroundMuted,
                    },
                  ]}
                >
                  [{item.time}] {item.text}
                </Text>
              ))}
            </SurfaceCard>
          ) : null}
        </View>
      </ScrollView>

      <Modal
        open={pendingConfirmation !== null}
        onOpenChange={(open) => {
          if (!open) setPendingConfirmation(null);
        }}
        title={
          pendingConfirmation
            ? t("power.confirmTitle", {
                action: t(`actions.${pendingConfirmation.action}`),
                label: pendingConfirmation.label,
              })
            : t("power.confirmFallbackTitle")
        }
        icon={<Icon name="AlertTriangle" size={18} color={theme.colors.statusWarning} />}
      >
        <Modal.Content>
          <Text style={[styles.modalText, { color: theme.colors.foreground }]}>
            {pendingConfirmation &&
              t("power.confirmBody", {
                action: t(`actions.${pendingConfirmation.action}`),
                label: pendingConfirmation.label,
                seconds: defaultDelay,
              })}
          </Text>
          {pendingConfirmation?.action === "shutdown" &&
          (pendingConfirmation.kind === "local"
            ? isMacHost
            : confirmedRemote?.peer?.platform === "macos") ? (
            <NoticeBox
              tone="danger"
              icon="AlertTriangle"
              text={t("power.macShutdownWarning")}
              theme={theme}
            />
          ) : null}
          {pendingConfirmation && !canConfirmPower && (
            <NoticeBox
              tone="warning"
              text={t("power.stateChangedWarning")}
              theme={theme}
            />
          )}
          <View style={styles.modalFooter}>
            <ActionButton
              grid
              label={t("common.cancel")}
              variant="ghost"
              theme={theme}
              onPress={() => setPendingConfirmation(null)}
            />
            <ActionButton
              grid
              label={
                pendingConfirmation
                  ? t("power.confirmAction", { action: t(`actions.${pendingConfirmation.action}`) })
                  : t("common.confirm")
              }
              icon="Power"
              variant={pendingConfirmation?.action === "shutdown" ? "danger" : "primary"}
              disabled={!canConfirmPower || executing !== null}
              theme={theme}
              onPress={() => {
                void handleConfirmPower();
              }}
            />
          </View>
        </Modal.Content>
      </Modal>

      <PeerModal
        open={modalOpen}
        initialPeer={editingPeer}
        knownHosts={knownHosts.filter((target) => !isCloudHostLabel(target.label))}
        saving={settings.saving}
        theme={theme}
        onClose={() => {
          setModalOpen(false);
          setEditingPeer(null);
        }}
        onSave={handleSavePeer}
      />
    </View>
  );
  return <CompactLayout.Provider value={compact}>{content}</CompactLayout.Provider>;
}

const DELAY_OPTIONS = [2, 3, 5, 10] as const;

export function PowerSettingsScreen({ theme, host }: PluginSurfaceProps) {
  const { t } = useTranslation(messages);
  const settings = useSettings(powerSettings);
  const textStyle = useMemo(() => ({ color: theme.colors.foreground }), [theme]);
  const mutedStyle = useMemo(() => ({ color: theme.colors.foregroundMuted }), [theme]);
  const { localInfo, localError, loadLocal } = useLocalPowerInfo(host.id);

  if (localError) {
    return (
      <SettingsSection title={t("settings.title")}>
        <NoticeBox
          tone="danger"
          icon="AlertTriangle"
          text={t("capabilities.readLocalError", { error: localError })}
          theme={theme}
        />
        <SettingsAction
          label={t("settings.reloadLocalInfo")}
          actionLabel={t("common.retry")}
          onPress={() => void loadLocal()}
        />
      </SettingsSection>
    );
  }
  if (!localInfo || settings.status === "loading") {
    return <Text style={mutedStyle}>{t("settings.loading")}</Text>;
  }
  if (settings.status !== "ready") {
    return (
      <SettingsSection title={t("settings.title")}>
        <Text style={textStyle}>{settings.error}</Text>
        <SettingsAction
          label={t("settings.reloadSettings")}
          actionLabel={t("common.retry")}
          onPress={() => void settings.reload()}
        />
        {settings.status === "invalid" ? (
          <SettingsAction
            label={t("settings.resetDefaults")}
            actionLabel={t("common.reset")}
            onPress={() => void settings.reset()}
          />
        ) : null}
      </SettingsSection>
    );
  }

  return (
    <SettingsSection
      title={t("settings.title")}
      info={t("settings.info", { host: host.label })}
    >
      {localInfo.blockedReason ? (
        <NoticeBox
          tone="warning"
          icon="Info"
          text={t("capabilities.containerRemoteOnly")}
          theme={theme}
        />
      ) : null}
      {settings.saveError ? (
        <NoticeBox theme={theme} tone="danger" icon="AlertTriangle" text={settings.saveError} />
      ) : null}
      <SettingsCard>
        <SettingsSelect
          label={t("settings.delayLabel")}
          hint={t("settings.delayHint")}
          value={String(settings.values.defaultDelaySeconds)}
          options={DELAY_OPTIONS.map((count) => ({
            value: String(count),
            label: t(count === 3 ? "settings.delayRecommended" : "settings.delaySeconds", { count }),
          }))}
          disabled={settings.saving}
          onValueChange={(value) => {
            void settings.save(
              { ...settings.values, defaultDelaySeconds: Number.parseInt(value, 10) || 3 },
              settings.revision,
            );
          }}
        />
        <SettingsSwitch
          label={t("settings.allowMacShutdownLabel")}
          hint={t("settings.allowMacShutdownHint")}
          value={settings.values.allowMacShutdown}
          disabled={settings.saving}
          onValueChange={(allowMacShutdown) => {
            void settings.save({ ...settings.values, allowMacShutdown }, settings.revision);
          }}
        />
        <SettingsRow
          label={t("settings.registeredPeersLabel")}
          hint={t("settings.registeredPeersHint")}
        >
          <Text style={textStyle}>{t("settings.registeredPeersCount", { count: settings.values.peers.length })}</Text>
        </SettingsRow>
      </SettingsCard>
    </SettingsSection>
  );
}
