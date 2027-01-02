import React from 'react';
import { ActivityIndicator, Image, Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { formatBytes } from '../api';
import { ZP_COLORS } from './UI';

const LOGO_SRC = require('../../assets/logo.png');

export interface QueueProgress {
  currentBatch: number;
  totalBatches: number;
  processedBytes: number;
  totalBytes: number;
  elapsedSec: number;
  etaSec: number | null;
}

interface Props {
  visible: boolean;
  title?: string;
  progress?: QueueProgress | null;
  onCancel?: () => void;
}

function formatDuration(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export const ScanningOverlay: React.FC<Props> = ({
  visible,
  title = 'Scanning Folder',
  progress = null,
  onCancel,
}) => {
  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.processedBytes / progress.totalBytes) * 100))
      : 0;

  return (
    <Modal visible={visible} transparent animationType="fade">
      <View style={styles.backdrop}>
        <View style={styles.card}>
          <View style={styles.logoRow}>
            <Image source={LOGO_SRC} style={styles.logo} resizeMode="contain" />
            <Text style={styles.title}>{title}</Text>
          </View>

          {progress ? (
            <View style={styles.progressBox}>
              <Text style={styles.stage}>
                Batch {progress.currentBatch} of {progress.totalBatches} • {pct}%
              </Text>
              <Text style={styles.bytesMeta}>
                {formatBytes(progress.processedBytes)} of {formatBytes(progress.totalBytes)}
              </Text>
              <View style={styles.track}>
                <View style={[styles.fillBar, { width: `${pct}%` }]} />
              </View>
              <View style={styles.timerRow}>
                <Text style={styles.timerTxt}>Elapsed {formatDuration(progress.elapsedSec)}</Text>
                <Text style={styles.timerTxt}>
                  {progress.etaSec !== null ? `~${formatDuration(progress.etaSec)} left` : 'Starting…'}
                </Text>
              </View>
              {onCancel ? (
                <TouchableOpacity style={styles.cancelBtn} onPress={onCancel} activeOpacity={0.8}>
                  <Text style={styles.cancelTxt}>Stop</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          ) : (
            <View style={styles.scanWait}>
              <ActivityIndicator size="small" color={ZP_COLORS.blue} />
              <Text style={styles.waitTxt}>Reading folder files…</Text>
            </View>
          )}
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(32, 33, 36, 0.4)',
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  card: {
    width: '100%',
    maxWidth: 320,
    backgroundColor: ZP_COLORS.white,
    borderRadius: 18,
    borderWidth: 1,
    borderColor: ZP_COLORS.border,
    padding: 20,
  },
  logoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 14,
  },
  logo: {
    width: 28,
    height: 28,
    borderRadius: 7,
  },
  title: {
    color: ZP_COLORS.ink,
    fontSize: 16,
    fontWeight: '700',
  },
  scanWait: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 6,
  },
  waitTxt: {
    color: ZP_COLORS.inkSecondary,
    fontSize: 13,
    fontWeight: '500',
  },
  progressBox: {
    width: '100%',
  },
  stage: {
    color: ZP_COLORS.ink,
    fontSize: 13,
    fontWeight: '700',
    marginBottom: 2,
  },
  bytesMeta: {
    color: ZP_COLORS.inkSecondary,
    fontSize: 12,
    fontWeight: '500',
    marginBottom: 10,
  },
  track: {
    width: '100%',
    height: 6,
    borderRadius: 3,
    backgroundColor: ZP_COLORS.blueLight,
    overflow: 'hidden',
  },
  fillBar: {
    height: 6,
    borderRadius: 3,
    backgroundColor: ZP_COLORS.blue,
  },
  timerRow: {
    width: '100%',
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginTop: 10,
  },
  timerTxt: {
    fontSize: 11,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
  },
  cancelBtn: {
    marginTop: 14,
    alignSelf: 'flex-end',
    paddingVertical: 7,
    paddingHorizontal: 14,
    borderRadius: 8,
    backgroundColor: ZP_COLORS.surface,
  },
  cancelTxt: {
    fontSize: 12,
    fontWeight: '700',
    color: ZP_COLORS.ink,
  },
});
