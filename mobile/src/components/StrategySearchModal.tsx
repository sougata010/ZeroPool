import React from 'react';
import {
  Modal,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { formatBytes, OptimizeResult } from '../api';

interface Props {
  visible: boolean;
  folderPath: string;
  result: OptimizeResult | null;
  onClose: () => void;
  onMerge: (universal: boolean) => void;
}

export const StrategySearchModal: React.FC<Props> = ({
  visible,
  folderPath,
  result,
  onClose,
  onMerge,
}) => {
  if (!result) return null;

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>ZeroPool Scan Result</Text>
              <Text style={styles.subPath} numberOfLines={1}>
                {folderPath}
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <MaterialIcons name="close" size={22} color="#5f6368" />
            </TouchableOpacity>
          </View>

          <View style={styles.optimalCard}>
            <View style={styles.optimalTop}>
              <MaterialIcons name="auto-awesome" size={16} color="#137333" />
              <Text style={styles.optimalBadge}>UNIFIED A∪B + LZMA2</Text>
            </View>
            <Text style={styles.optimalBig}>
              {result.optimal_savings_pct.toFixed(1)}% saved ({formatBytes(result.optimal_saved_bytes)})
            </Text>
            <Text style={styles.optimalMeta}>
              {result.file_count} files • {formatBytes(result.raw_total_bytes)} →{' '}
              {formatBytes(result.optimal_bytes)}
            </Text>
          </View>

          <TouchableOpacity
            style={styles.mergeBtn}
            activeOpacity={0.85}
            onPress={() => onMerge(true)}
          >
            <MaterialIcons name="save-alt" size={20} color="#ffffff" />
            <Text style={styles.mergeBtnTxt}>Save into ZeroPool</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(32, 33, 36, 0.45)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: '#ffffff',
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 24,
  },
  handle: {
    alignSelf: 'center',
    width: 36,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#dadce0',
    marginBottom: 14,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 14 },
  title: { color: '#202124', fontSize: 18, fontWeight: '600' },
  subPath: { color: '#5f6368', fontSize: 12, marginTop: 2 },
  closeBtn: { padding: 6, borderRadius: 20, backgroundColor: '#f1f3f4' },
  optimalCard: {
    backgroundColor: '#e6f4ea',
    borderRadius: 14,
    padding: 16,
    marginBottom: 16,
  },
  optimalTop: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  optimalBadge: { color: '#137333', fontSize: 11, fontWeight: '700', letterSpacing: 0.7 },
  optimalBig: { color: '#0d652d', fontSize: 21, fontWeight: '700', marginTop: 4 },
  optimalMeta: { color: '#137333', fontSize: 12, marginTop: 4 },
  mergeBtn: {
    flexDirection: 'row',
    backgroundColor: '#1a73e8',
    borderRadius: 12,
    paddingVertical: 14,
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
  },
  mergeBtnTxt: { color: '#ffffff', fontWeight: '600', fontSize: 15 },
});
