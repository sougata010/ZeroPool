import React from 'react';
import {
  ActivityIndicator,
  Image,
  StyleProp,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  ViewStyle,
} from 'react-native';
import { Ionicons as ExpoIonicons } from '@expo/vector-icons';
import glyphMap from '@expo/vector-icons/build/vendor/react-native-vector-icons/glyphmaps/Ionicons.json';

export type IconName = keyof typeof ExpoIonicons.glyphMap;

export function AppIcon({
  name,
  size = 20,
  color = '#202124',
  style,
}: {
  name: IconName;
  size?: number;
  color?: string;
  style?: StyleProp<ViewStyle>;
}) {
  const code = (glyphMap as Record<string, number>)[name];
  const glyph = code ? String.fromCodePoint(code) : '';
  return (
    <Text
      allowFontScaling={false}
      style={[
        {
          fontFamily: 'ionicons',
          fontSize: size,
          color,
          lineHeight: size + 2,
          textAlign: 'center',
          includeFontPadding: false,
        },
        style as any,
      ]}
    >
      {glyph}
    </Text>
  );
}

export const ZP_COLORS = {
  bg: '#f8f9fa',
  white: '#ffffff',
  surface: '#f1f3f4',
  border: '#e8eaed',
  borderStrong: '#dadce0',
  ink: '#202124',
  inkSecondary: '#5f6368',
  inkMuted: '#80868b',
  blue: '#1a73e8',
  blueDark: '#1967d2',
  blueLight: '#e8f0fe',
  blueBorder: '#aecbfa',
  green: '#137333',
  greenAccent: '#34a853',
  greenLight: '#e6f4ea',
  greenBorder: '#a8dab5',
  amber: '#b06000',
  amberAccent: '#fbbc04',
  amberLight: '#fef7e0',
  amberBorder: '#fde293',
  red: '#c5221f',
  redAccent: '#ea4335',
  redLight: '#fce8e6',
  redBorder: '#f6aea9',
};

const LOGO_SRC = require('../../assets/logo.png');

export function ScreenHeader({
  title,
  subtitle,
  badge,
  showLogo = true,
  rightAction,
}: {
  title: string;
  subtitle?: string;
  badge?: string;
  showLogo?: boolean;
  rightAction?: React.ReactNode;
}) {
  return (
    <View style={styles.header}>
      <View style={styles.headerLeft}>
        {showLogo ? (
          <View style={styles.headerLogoWrap}>
            <Image source={LOGO_SRC} style={styles.headerLogo} resizeMode="contain" />
          </View>
        ) : null}
        <View style={{ flex: 1 }}>
          <View style={styles.titleRow}>
            <Text style={styles.title} numberOfLines={1}>
              {title}
            </Text>
            {badge ? (
              <View style={styles.headerBadge}>
                <Text style={styles.headerBadgeText}>{badge}</Text>
              </View>
            ) : null}
          </View>
          {subtitle ? (
            <Text style={styles.subtitle} numberOfLines={1}>
              {subtitle}
            </Text>
          ) : null}
        </View>
      </View>
      {rightAction ? <View style={styles.headerRight}>{rightAction}</View> : null}
    </View>
  );
}

export function Card({
  children,
  style,
}: {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
}) {
  return <View style={[styles.card, style]}>{children}</View>;
}

type BadgeTone = 'blue' | 'green' | 'amber' | 'red' | 'neutral';

export function Badge({
  label,
  tone = 'blue',
}: {
  label: string;
  tone?: BadgeTone;
}) {
  const palette: Record<BadgeTone, { bg: string; border: string; text: string }> = {
    blue: { bg: ZP_COLORS.blueLight, border: ZP_COLORS.blueBorder, text: ZP_COLORS.blueDark },
    green: { bg: ZP_COLORS.greenLight, border: ZP_COLORS.greenBorder, text: ZP_COLORS.green },
    amber: { bg: ZP_COLORS.amberLight, border: ZP_COLORS.amberBorder, text: ZP_COLORS.amber },
    red: { bg: ZP_COLORS.redLight, border: ZP_COLORS.redBorder, text: ZP_COLORS.red },
    neutral: { bg: ZP_COLORS.surface, border: ZP_COLORS.borderStrong, text: ZP_COLORS.inkSecondary },
  };
  const c = palette[tone] || palette.neutral;
  return (
    <View style={[styles.badge, { backgroundColor: c.bg, borderColor: c.border }]}>
      <Text style={[styles.badgeText, { color: c.text }]}>{label}</Text>
    </View>
  );
}

export function MetricCard({
  label,
  value,
  meta,
  icon,
  accentColor = ZP_COLORS.blue,
}: {
  label: string;
  value: string;
  meta?: string;
  icon: IconName;
  accentColor?: string;
}) {
  return (
    <View style={styles.metricCard}>
      <View style={{ flex: 1 }}>
        <Text style={styles.metricLabel}>{label}</Text>
        <Text style={styles.metricValue} numberOfLines={1}>
          {value}
        </Text>
        {meta ? (
          <Text style={styles.metricMeta} numberOfLines={1}>
            {meta}
          </Text>
        ) : null}
      </View>
      <View
        style={[
          styles.metricIconWrap,
          {
            backgroundColor: `${accentColor}16`,
            borderColor: `${accentColor}38`,
          },
        ]}
      >
        <AppIcon name={icon} size={20} color={accentColor} />
      </View>
    </View>
  );
}

export function PrimaryButton({
  label,
  onPress,
  loading = false,
  disabled = false,
  variant = 'primary',
  icon,
  style,
}: {
  label: string;
  onPress: () => void;
  loading?: boolean;
  disabled?: boolean;
  variant?: 'primary' | 'secondary' | 'danger' | 'success';
  icon?: IconName;
  style?: StyleProp<ViewStyle>;
}) {
  const isSecondary = variant === 'secondary';
  const isDanger = variant === 'danger';
  const isSuccess = variant === 'success';

  return (
    <TouchableOpacity
      activeOpacity={0.85}
      onPress={onPress}
      disabled={disabled || loading}
      style={[
        styles.button,
        isSecondary && styles.buttonSecondary,
        isDanger && styles.buttonDanger,
        isSuccess && styles.buttonSuccess,
        (disabled || loading) && { opacity: 0.55 },
        style,
      ]}
    >
      {loading ? (
        <ActivityIndicator
          size="small"
          color={isSecondary ? ZP_COLORS.ink : ZP_COLORS.white}
        />
      ) : (
        <View style={styles.buttonInner}>
          {icon ? (
            <AppIcon
              name={icon}
              size={17}
              color={isSecondary ? ZP_COLORS.ink : ZP_COLORS.white}
              style={{ marginRight: 7 }}
            />
          ) : null}
          <Text
            style={[
              styles.buttonText,
              isSecondary && { color: ZP_COLORS.ink },
            ]}
          >
            {label}
          </Text>
        </View>
      )}
    </TouchableOpacity>
  );
}

export function EmptyState({
  icon = 'folder-open-outline',
  title,
  message,
  actionLabel,
  onAction,
}: {
  icon?: IconName;
  title: string;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <View style={styles.emptyWrap}>
      <View style={styles.emptyIconCircle}>
        <AppIcon name={icon} size={28} color={ZP_COLORS.blue} />
      </View>
      <Text style={styles.emptyTitle}>{title}</Text>
      <Text style={styles.emptyMessage}>{message}</Text>
      {actionLabel && onAction ? (
        <PrimaryButton
          label={actionLabel}
          onPress={onAction}
          icon="folder-open-outline"
          style={{ marginTop: 14, paddingVertical: 10, paddingHorizontal: 18 }}
        />
      ) : null}
    </View>
  );
}

export function LoadingView({ message = 'Loading…' }: { message?: string }) {
  return (
    <View style={styles.loadingWrap}>
      <View style={styles.loadingLogoBox}>
        <Image source={LOGO_SRC} style={styles.loadingLogo} resizeMode="contain" />
      </View>
      <Text style={styles.loadingBrand}>ZeroPool</Text>
      <ActivityIndicator size="small" color={ZP_COLORS.blue} style={{ marginTop: 12 }} />
      <Text style={styles.loadingText}>{message}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingTop: 12,
    paddingBottom: 12,
    backgroundColor: ZP_COLORS.white,
    borderBottomWidth: 1,
    borderBottomColor: ZP_COLORS.border,
  },
  headerLeft: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 11,
    paddingRight: 8,
  },
  headerLogoWrap: {
    width: 38,
    height: 38,
    borderRadius: 11,
    overflow: 'hidden',
    backgroundColor: ZP_COLORS.blueLight,
    borderWidth: 1,
    borderColor: ZP_COLORS.blueBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  headerLogo: {
    width: 38,
    height: 38,
  },
  headerRight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  title: {
    fontSize: 19,
    fontWeight: '800',
    color: ZP_COLORS.ink,
    letterSpacing: -0.3,
  },
  headerBadge: {
    backgroundColor: ZP_COLORS.blueLight,
    borderColor: ZP_COLORS.blueBorder,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 2,
    borderRadius: 999,
  },
  headerBadgeText: {
    fontSize: 10,
    fontWeight: '800',
    color: ZP_COLORS.blueDark,
    textTransform: 'uppercase',
    letterSpacing: 0.3,
  },
  subtitle: {
    fontSize: 12,
    color: ZP_COLORS.inkSecondary,
    marginTop: 2,
    fontWeight: '500',
  },
  card: {
    backgroundColor: ZP_COLORS.white,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: ZP_COLORS.border,
    padding: 15,
  },
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  badgeText: {
    fontSize: 10,
    fontWeight: '800',
    textTransform: 'uppercase',
    letterSpacing: 0.4,
  },
  metricCard: {
    flex: 1,
    minWidth: '47%',
    backgroundColor: ZP_COLORS.white,
    borderRadius: 16,
    borderWidth: 1,
    borderColor: ZP_COLORS.border,
    padding: 14,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  metricLabel: {
    fontSize: 10,
    fontWeight: '800',
    color: ZP_COLORS.inkMuted,
    textTransform: 'uppercase',
    letterSpacing: 0.5,
  },
  metricValue: {
    fontSize: 21,
    fontWeight: '800',
    color: ZP_COLORS.ink,
    marginTop: 3,
  },
  metricMeta: {
    fontSize: 11,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
    marginTop: 2,
  },
  metricIconWrap: {
    width: 40,
    height: 40,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  button: {
    backgroundColor: ZP_COLORS.blue,
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  buttonSecondary: {
    backgroundColor: ZP_COLORS.surface,
    borderWidth: 1,
    borderColor: ZP_COLORS.borderStrong,
  },
  buttonDanger: {
    backgroundColor: ZP_COLORS.redAccent,
  },
  buttonSuccess: {
    backgroundColor: ZP_COLORS.green,
  },
  buttonInner: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  buttonText: {
    color: ZP_COLORS.white,
    fontSize: 13,
    fontWeight: '700',
  },
  emptyWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 36,
    paddingHorizontal: 20,
    backgroundColor: ZP_COLORS.white,
    borderRadius: 16,
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: ZP_COLORS.borderStrong,
  },
  emptyIconCircle: {
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: ZP_COLORS.blueLight,
    alignItems: 'center',
    justifyContent: 'center',
  },
  emptyTitle: {
    fontSize: 15,
    fontWeight: '700',
    color: ZP_COLORS.ink,
    marginTop: 12,
  },
  emptyMessage: {
    fontSize: 12,
    color: ZP_COLORS.inkSecondary,
    textAlign: 'center',
    marginTop: 5,
    lineHeight: 18,
  },
  loadingWrap: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 32,
    backgroundColor: ZP_COLORS.bg,
  },
  loadingLogoBox: {
    width: 82,
    height: 82,
    borderRadius: 24,
    backgroundColor: ZP_COLORS.white,
    borderWidth: 2,
    borderColor: ZP_COLORS.blueBorder,
    padding: 8,
    alignItems: 'center',
    justifyContent: 'center',
    elevation: 4,
  },
  loadingLogo: {
    width: '100%',
    height: '100%',
    borderRadius: 16,
  },
  loadingBrand: {
    marginTop: 14,
    fontSize: 20,
    fontWeight: '800',
    color: ZP_COLORS.ink,
    letterSpacing: -0.3,
  },
  loadingText: {
    marginTop: 4,
    fontSize: 12,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
  },
});
