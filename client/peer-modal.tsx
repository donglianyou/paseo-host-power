import type { PluginTheme } from "@getpaseo/plugin";
import { useTranslation, type PluginHostSummary } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import {
  isValidIpv4,
  normalizeMacAddress,
  type LanPeer,
  type PlatformKind,
  type WakeMode,
} from "../shared/contracts";
import { messages } from "./messages";
import { ActionButton } from "./ui-kit";

const styles = StyleSheet.create({
  field: {
    gap: 6,
  },
  label: {
    fontSize: 12,
    fontWeight: "600",
  },
  hint: {
    fontSize: 11,
    lineHeight: 16,
  },
  input: {
    minHeight: 44,
    borderRadius: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
    fontSize: 13,
  },
  row: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  optionChip: {
    minHeight: 44,
    maxWidth: "100%",
    justifyContent: "center",
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 8,
    borderWidth: 1,
  },
  optionText: {
    fontSize: 12,
    fontWeight: "500",
  },
  footer: {
    flexWrap: "wrap",
    flexDirection: "row",
    justifyContent: "flex-end",
    gap: 8,
    marginTop: 4,
  },
  error: {
    fontSize: 12,
    lineHeight: 17,
  },
});

const PLATFORM_VALUES: readonly PlatformKind[] = ["windows", "macos", "linux", "other"];
const WAKE_MODE_VALUES: readonly WakeMode[] = ["shutdown", "sleep"];

export interface PeerModalProps {
  open: boolean;
  initialPeer: LanPeer | null;
  knownHosts: readonly PluginHostSummary[];
  saving: boolean;
  theme: PluginTheme;
  onClose: () => void;
  onSave: (peer: LanPeer) => Promise<void>;
}

export function PeerModal({
  open,
  initialPeer,
  knownHosts,
  saving,
  theme,
  onClose,
  onSave,
}: PeerModalProps) {
  const { t } = useTranslation(messages);
  const [label, setLabel] = useState("");
  const [serverId, setServerId] = useState("");
  const [mac, setMac] = useState("");
  const [ip, setIp] = useState("");
  const [broadcast, setBroadcast] = useState("192.168.1.255");
  const [wolPort, setWolPort] = useState("9");
  const [paseoPort, setPaseoPort] = useState("6767");
  const [platform, setPlatform] = useState<PlatformKind>("windows");
  const [wakeMode, setWakeMode] = useState<WakeMode>("shutdown");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (initialPeer) {
      setLabel(initialPeer.label);
      setServerId(initialPeer.serverId);
      setMac(initialPeer.mac);
      setIp(initialPeer.ip);
      setBroadcast(initialPeer.broadcast || "192.168.1.255");
      setWolPort(String(initialPeer.wolPort));
      setPaseoPort(String(initialPeer.paseoPort));
      setPlatform(initialPeer.platform);
      setWakeMode(initialPeer.wakeMode);
      setNotes(initialPeer.notes);
    } else {
      setLabel("");
      setServerId("");
      setMac("");
      setIp("");
      setBroadcast("192.168.1.255");
      setWolPort("9");
      setPaseoPort("6767");
      setPlatform("windows");
      setWakeMode("shutdown");
      setNotes("");
    }
  }, [open, initialPeer]);

  const handleSubmit = async () => {
    const trimmedLabel = label.trim();
    if (!trimmedLabel) {
      setError(t("modal.errNameRequired"));
      return;
    }
    const normalizedMac = normalizeMacAddress(mac);
    if (!normalizedMac) {
      setError(t("modal.errInvalidMac"));
      return;
    }
    const trimmedIp = ip.trim();
    if (trimmedIp && !isValidIpv4(trimmedIp)) {
      setError(t("modal.errInvalidIp"));
      return;
    }
    const trimmedBroadcast = broadcast.trim();
    if (trimmedBroadcast && !isValidIpv4(trimmedBroadcast)) {
      setError(t("modal.errInvalidBroadcast"));
      return;
    }
    const parsedWolPort = Number.parseInt(wolPort.trim() || "9", 10);
    if (!Number.isInteger(parsedWolPort) || parsedWolPort < 1 || parsedWolPort > 65535) {
      setError(t("modal.errInvalidWolPort"));
      return;
    }
    const parsedPaseoPort = Number.parseInt(paseoPort.trim() || "6767", 10);
    if (!Number.isInteger(parsedPaseoPort) || parsedPaseoPort < 1 || parsedPaseoPort > 65535) {
      setError(t("modal.errInvalidPaseoPort"));
      return;
    }
    setError(null);
    const id =
      initialPeer?.id ||
      `peer_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    await onSave({
      id,
      label: trimmedLabel,
      serverId: serverId.trim(),
      mac: normalizedMac,
      ip: trimmedIp,
      broadcast: trimmedBroadcast || "192.168.1.255",
      wolPort: parsedWolPort,
      paseoPort: parsedPaseoPort,
      platform,
      wakeMode,
      notes: notes.trim(),
    });
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) onClose();
      }}
      title={initialPeer ? t("modal.editTitle") : t("modal.addTitle")}
      icon={<Icon name="Power" size={18} color={theme.colors.foreground} />}
    >
      <Modal.Content>
        {knownHosts.length > 0 ? (
          <View style={styles.field}>
            <Text style={[styles.label, { color: theme.colors.foreground }]}>
              {t("modal.quickLinkHost")}
            </Text>
            <View style={styles.row}>
              {knownHosts.map((host) => {
                const selected = serverId === host.serverId;
                return (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    key={host.serverId}
                    onPress={() => {
                      setServerId(host.serverId);
                      if (!label.trim()) setLabel(host.label);
                    }}
                    style={[
                      styles.optionChip,
                      {
                        backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
                        borderColor: selected ? theme.colors.accent : theme.colors.border,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        styles.optionText,
                        {
                          color: selected
                            ? theme.colors.accentForeground
                            : theme.colors.foreground,
                        },
                      ]}
                    >
                      {host.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </View>
        ) : null}

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.deviceName")}
          </Text>
          <TextInput
            value={label}
            onChangeText={setLabel}
            placeholder={t("modal.deviceNamePlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.macLabel")}
          </Text>
          <TextInput
            value={mac}
            onChangeText={setMac}
            autoCapitalize="characters"
            autoCorrect={false}
            placeholder={t("modal.macPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.ipLabel")}
          </Text>
          <TextInput
            value={ip}
            onChangeText={setIp}
            autoCorrect={false}
            placeholder={t("modal.ipPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.broadcastLabel")}
          </Text>
          <TextInput
            value={broadcast}
            onChangeText={setBroadcast}
            autoCorrect={false}
            placeholder={t("modal.broadcastPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.platformLabel")}
          </Text>
          <View style={styles.row}>
            {PLATFORM_VALUES.map((value) => {
              const selected = platform === value;
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  key={value}
                  onPress={() => {
                    setPlatform(value);
                    if (value === "macos") setWakeMode("sleep");
                    else if (value === "windows") setWakeMode("shutdown");
                  }}
                  style={[
                    styles.optionChip,
                    {
                      backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.optionText,
                      {
                        color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                      },
                    ]}
                  >
                    {t(`platform.${value}`)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.wakeCapabilityLabel")}
          </Text>
          <View style={styles.row}>
            {WAKE_MODE_VALUES.map((value) => {
              const selected = wakeMode === value;
              return (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ selected }}
                  key={value}
                  onPress={() => setWakeMode(value)}
                  style={[
                    styles.optionChip,
                    {
                      backgroundColor: selected ? theme.colors.accent : theme.colors.surface2,
                      borderColor: selected ? theme.colors.accent : theme.colors.border,
                    },
                  ]}
                >
                  <Text
                    style={[
                      styles.optionText,
                      {
                        color: selected ? theme.colors.accentForeground : theme.colors.foreground,
                      },
                    ]}
                  >
                    {value === "shutdown" ? t("modal.wakeModeShutdown") : t("modal.wakeModeSleep")}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.serverIdLabel")}
          </Text>
          <TextInput
            value={serverId}
            onChangeText={setServerId}
            autoCorrect={false}
            placeholder={t("modal.serverIdPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.portsLabel")}
          </Text>
          <View style={styles.row}>
            <TextInput
              keyboardType="number-pad"
              value={wolPort}
              onChangeText={setWolPort}
              placeholder="9"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  flex: 1,
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            />
            <TextInput
              keyboardType="number-pad"
              value={paseoPort}
              onChangeText={setPaseoPort}
              placeholder="6767"
              placeholderTextColor={theme.colors.foregroundMuted}
              style={[
                styles.input,
                {
                  flex: 1,
                  color: theme.colors.foreground,
                  backgroundColor: theme.colors.surface2,
                  borderColor: theme.colors.border,
                },
              ]}
            />
          </View>
        </View>

        <View style={styles.field}>
          <Text style={[styles.label, { color: theme.colors.foreground }]}>
            {t("modal.notesLabel")}
          </Text>
          <TextInput
            value={notes}
            onChangeText={setNotes}
            placeholder={t("modal.notesPlaceholder")}
            placeholderTextColor={theme.colors.foregroundMuted}
            style={[
              styles.input,
              {
                color: theme.colors.foreground,
                backgroundColor: theme.colors.surface2,
                borderColor: theme.colors.border,
              },
            ]}
          />
        </View>

        {error ? (
          <Text style={[styles.error, { color: theme.colors.statusDanger }]}>{error}</Text>
        ) : null}

        <View style={styles.footer}>
          <ActionButton
            label={t("common.cancel")}
            variant="ghost"
            theme={theme}
            disabled={saving}
            onPress={onClose}
          />
          <ActionButton
            label={t("common.saveDevice")}
            icon="Check"
            variant="primary"
            theme={theme}
            loading={saving}
            onPress={() => {
              void handleSubmit();
            }}
          />
        </View>
      </Modal.Content>
    </Modal>
  );
}
