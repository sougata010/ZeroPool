import React from 'react';
import {
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { formatBytes, OptimizeResult } from '../api';

interface Props {
  visible: boolean;
  folderPath: string;
  result: OptimizeResult | null;
  onClose: () => void;
  onMerge: (universal: boolean) => Promise<void>;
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
    <Modal visible={visible} animationType="slide" transparent>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Space Savings Estimate</Text>
              <Text style={styles.subPath} numberOfLines={1}>
                {folderPath}
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <Text style={styles.closeTxt}>Close</Text>
            </TouchableOpacity>
          </View>

          <ScrollView showsVerticalScrollIndicator={false}>
            <View style={styles.optimalCard}>
              <Text style={styles.optimalBadge}>OPTIMAL SAVING</Text>
              <Text style={styles.optimalBig}>
                Save {result.optimal_savings_pct.toFixed(1)}% ({formatBytes(result.optimal_saved_bytes)})
              </Text>
              <Text style={styles.optimalMeta}>
                {result.file_count} files • {formatBytes(result.raw_total_bytes)} →{' '}
                {formatBytes(result.optimal_bytes)} via {result.optimal_strategy}
              </Text>
            </View>

            <Text style={styles.sectionLabel}>Strategy Comparison</Text>
            {result.strategies.map((s) => (
              <View key={s.name} style={[styles.stratCard, s.is_optimal && styles.stratCardBest]}>
                <View style={styles.stratTop}>
                  <Text style={styles.stratName}>
                    {s.name.replace(/_/g, ' ')} {s.is_optimal ? '• Recommended' : ''}
                  </Text>
                  <Text style={[styles.stratPct, s.is_optimal && styles.stratPctBest]}>
                    {s.savings_pct.toFixed(1)}%
                  </Text>
                </View>
                <View style={styles.barBg}>
                  <View
                    style={[
                      styles.barFill,
                      { width: `${Math.max(4, Math.min(100, s.savings_pct))}%` },
                      s.is_optimal && styles.barFillBest,
                    ]}
                  />
                </View>
                <Text style={styles.stratMeta}>
                  Output: {formatBytes(s.archive_bytes)} • Saved: {formatBytes(s.saved_bytes)}
                </Text>
              </View>
            ))}
          </ScrollView>

          <TouchableOpacity
            style={styles.mergeBtn}
            onPress={() => onMerge(result.optimal_strategy === 'solid_lzma_union')}
          >
            <Text style={styles.mergeBtnTxt}>Add & Deduplicate into ZeroPool</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.45)', justifyContent: 'flex-end' },
  sheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 28,
    borderTopRightRadius: 28,
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 24,
    maxHeight: '82%',
  },
  handle: {
    alignSelf: 'center',
    width: 40,
    height: 4,
    borderRadius: 2,
    backgroundColor: '#CBD5E1',
    marginBottom: 14,
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', marginBottom: 14 },
  title: { color: '#1F2937', fontSize: 19, fontWeight: '700' },
  subPath: { color: '#5F6368', fontSize: 12, marginTop: 2 },
  closeBtn: { paddingHorizontal: 10, paddingVertical: 6 },
  closeTxt: { color: '#1A73E8', fontWeight: '600', fontSize: 14 },
  optimalCard: {
    backgroundColor: '#E6F4EA',
    borderRadius: 18,
    padding: 16,
    marginBottom: 16,
  },
  optimalBadge: { color: '#137333', fontSize: 11, fontWeight: '800', letterSpacing: 0.7 },
  optimalBig: { color: '#0D652D', fontSize: 21, fontWeight: '800', marginTop: 4 },
  optimalMeta: { color: '#137333', fontSize: 12, marginTop: 4 },
  sectionLabel: { color: '#5F6368', fontSize: 12, fontWeight: '700', marginBottom: 8 },
  stratCard: {
    backgroundColor: '#F8FAFC',
    borderRadius: 14,
    padding: 12,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  stratCardBest: { borderColor: '#1A73E8', backgroundColor: '#F0F6FF' },
  stratTop: { flexDirection: 'row', justifyContent: 'space-between', marginBottom: 6 },
  stratName: { color: '#1F2937', fontWeight: '600', fontSize: 13, textTransform: 'capitalize' },
  stratPct: { color: '#5F6368', fontWeight: '700', fontSize: 13 },
  stratPctBest: { color: '#1A73E8' },
  barBg: { height: 6, backgroundColor: '#E2E8F0', borderRadius: 3, overflow: 'hidden', marginBottom: 6 },
  barFill: { height: 6, backgroundColor: '#94A3B8', borderRadius: 3 },
  barFillBest: { backgroundColor: '#1A73E8' },
  stratMeta: { color: '#5F6368', fontSize: 11 },
  mergeBtn: {
    backgroundColor: '#1A73E8',
    borderRadius: 14,
    paddingVertical: 15,
    alignItems: 'center',
    marginTop: 12,
  },
  mergeBtnTxt: { color: '#FFFFFF', fontWeight: '700', fontSize: 15 },
});
