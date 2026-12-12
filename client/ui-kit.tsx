import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";

// Compact sheets can render outside the screen provider through a native portal.
export const CompactLayout = createContext(true);

export type ButtonVariant = "primary" | "secondary" | "outline" | "ghost" | "danger";

export interface ActionButtonProps {
  label: string;
  icon?: string;
  variant?: ButtonVariant;
  size?: "sm" | "md";
  grid?: boolean;
  disabled?: boolean;
  loading?: boolean;
  theme: PluginTheme;
  onPress: () => void;
}

const styles = StyleSheet.create({
  buttonBase: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 6,
    borderRadius: 999,
    borderWidth: 1,
  },
  touchButton: {
    minHeight: 44,
    paddingHorizontal: 10,
    borderRadius: 12,
  },
  gridButton: {
    flexBasis: "47%",
    flexGrow: 1,
    alignSelf: "stretch",
  },
  buttonSm: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    minHeight: 32,
  },
  buttonMd: {
    paddingHorizontal: 16,
    paddingVertical: 9,
    minHeight: 38,
  },
  textSm: {
    minWidth: 0,
    flexShrink: 1,
    textAlign: "center",
    fontSize: 12,
    fontWeight: "600",
  },
  textMd: {
    minWidth: 0,
    flexShrink: 1,
    textAlign: "center",
    fontSize: 13,
    fontWeight: "600",
  },
  pill: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: 9,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
  },
  dot: {
    width: 6,
    height: 6,
    borderRadius: 999,
  },
  pillText: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 11,
    fontWeight: "600",
  },
  chip: {
    maxWidth: "100%",
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 6,
    borderWidth: 1,
  },
  chipText: {
    minWidth: 0,
    flexShrink: 1,
    fontSize: 11,
  },
  card: {
    borderRadius: 12,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  notice: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: 8,
    borderRadius: 10,
    borderWidth: 1,
    padding: 10,
  },
  noticeText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 18,
  },
});

export function ActionButton({
  label,
  icon,
  variant = "secondary",
  size = "sm",
  grid = false,
  disabled = false,
  loading = false,
  theme,
  onPress,
}: ActionButtonProps) {
  const compact = useContext(CompactLayout);
  const isDisabled = disabled || loading;
  let backgroundColor = theme.colors.surface2;
  let borderColor = theme.colors.border;
  let textColor = theme.colors.foreground;

  if (variant === "primary") {
    backgroundColor = theme.colors.accent;
    borderColor = theme.colors.accent;
    textColor = theme.colors.accentForeground;
  } else if (variant === "outline") {
    backgroundColor = "transparent";
    borderColor = theme.colors.border;
    textColor = theme.colors.foreground;
  } else if (variant === "ghost") {
    backgroundColor = "transparent";
    borderColor = "transparent";
    textColor = theme.colors.foregroundMuted;
  } else if (variant === "danger") {
    backgroundColor = theme.colors.surface1;
    borderColor = theme.colors.statusDanger;
    textColor = theme.colors.statusDanger;
  }

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled: isDisabled, busy: loading }}
      disabled={isDisabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.buttonBase,
        size === "md" ? styles.buttonMd : styles.buttonSm,
        compact && styles.touchButton,
        compact && grid && styles.gridButton,
        {
          backgroundColor,
          borderColor,
          opacity: isDisabled ? 0.45 : pressed ? 0.8 : 1,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={size === "md" ? 15 : 13} color={textColor} /> : null}
      <Text style={[size === "md" ? styles.textMd : styles.textSm, { color: textColor }]}>
        {loading ? `${label}…` : label}
      </Text>
    </Pressable>
  );
}

export type Tone = "muted" | "success" | "warning" | "danger" | "accent";

function resolveToneColor(theme: PluginTheme, tone: Tone): string {
  switch (tone) {
    case "success":
      return theme.colors.statusSuccess;
    case "warning":
      return theme.colors.statusWarning;
    case "danger":
      return theme.colors.statusDanger;
    case "accent":
      return theme.colors.accent;
    default:
      return theme.colors.foregroundMuted;
  }
}

export function StatusPill({
  label,
  tone = "muted",
  dot = true,
  theme,
}: {
  label: string;
  tone?: Tone;
  dot?: boolean;
  theme: PluginTheme;
}) {
  const color = resolveToneColor(theme, tone);
  return (
    <View
      style={[
        styles.pill,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: tone === "muted" ? theme.colors.border : color,
        },
      ]}
    >
      {dot ? <View style={[styles.dot, { backgroundColor: color }]} /> : null}
      <Text style={[styles.pillText, { color }]}>{label}</Text>
    </View>
  );
}

export function MetaChip({
  icon,
  label,
  theme,
}: {
  icon?: string;
  label: string;
  theme: PluginTheme;
}) {
  return (
    <View
      style={[
        styles.chip,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {icon ? <Icon name={icon} size={12} color={theme.colors.foregroundMuted} /> : null}
      <Text style={[styles.chipText, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

export function SurfaceCard({
  children,
  theme,
}: {
  children: ReactNode;
  theme: PluginTheme;
}) {
  const compact = useContext(CompactLayout);
  return (
    <View
      style={[
        styles.card,
        compact && { padding: 12, gap: 10 },
        {
          backgroundColor: theme.colors.surface1,
          borderColor: theme.colors.border,
        },
      ]}
    >
      {children}
    </View>
  );
}

export function NoticeBox({
  tone = "muted",
  icon = "Info",
  text,
  theme,
}: {
  tone?: Tone;
  icon?: string;
  text: string;
  theme: PluginTheme;
}) {
  const color = resolveToneColor(theme, tone);
  return (
    <View
      style={[
        styles.notice,
        {
          backgroundColor: theme.colors.surface2,
          borderColor: tone === "muted" ? theme.colors.border : color,
        },
      ]}
    >
      <Icon name={icon} size={15} color={color} />
      <Text
        style={[
          styles.noticeText,
          { color: tone === "muted" ? theme.colors.foregroundMuted : theme.colors.foreground },
        ]}
      >
        {text}
      </Text>
    </View>
  );
}
