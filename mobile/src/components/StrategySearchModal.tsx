import React, { useEffect, useMemo, useState } from 'react';
import {
  Modal,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { DriveFileItem, formatBytes, OptimizeResult, ScannedFileEntry } from '../api';
import { AppIcon, Badge, PrimaryButton, ZP_COLORS } from './UI';

interface Props {
  visible: boolean;
  folderPath: string;
  result: OptimizeResult | null;
  existingFiles: DriveFileItem[];
  onClose: () => void;
  onSaveSelected: (selectedFiles: ScannedFileEntry[]) => void;
}

export const StrategySearchModal: React.FC<Props> = ({
  visible,
  folderPath,
  result,
  existingFiles,
  onClose,
  onSaveSelected,
}) => {
  const existingMap = useMemo(() => {
    const m = new Map<string, number>();
    for (const f of existingFiles) {
      m.set(f.name, f.original_size);
    }
    return m;
  }, [existingFiles]);

  const scannedFiles = useMemo(() => result?.files ?? [], [result]);

  const [selectedSet, setSelectedSet] = useState<Set<string>>(new Set());

  useEffect(() => {
    if (!visible || !result) return;
    const initial = new Set<string>();
    for (const f of scannedFiles) {
      const savedSize = existingMap.get(f.name);
      if (savedSize !== f.size) {
        initial.add(f.name);
      }
    }
    setSelectedSet(initial);
  }, [visible, result, scannedFiles, existingMap]);

  if (!result) return null;

  const toggleFile = (name: string) => {
    setSelectedSet((prev) => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  };

  const selectAllNew = () => {
    const next = new Set<string>();
    for (const f of scannedFiles) {
      if (existingMap.get(f.name) !== f.size) {
        next.add(f.name);
      }
    }
    setSelectedSet(next);
  };

  const clearSelection = () => {
    setSelectedSet(new Set());
  };

  const selectedList = scannedFiles.filter((f) => selectedSet.has(f.name));
  const selectedBytes = selectedList.reduce((acc, f) => acc + f.size, 0);
  const totalFolderBytes = result.total_folder_bytes ?? result.raw_total_bytes;
  const estPct = Math.max(0, result.optimal_savings_pct);
  const estSavedBytes = Math.round(selectedBytes * (estPct / 100));

  return (
    <Modal visible={visible} animationType="slide" transparent onRequestClose={onClose}>
      <View style={styles.backdrop}>
        <View style={styles.sheet}>
          <View style={styles.handle} />
          <View style={styles.headerRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.title}>Select Files to Save</Text>
              <Text style={styles.subPath} numberOfLines={1}>
                {folderPath}
              </Text>
            </View>
            <TouchableOpacity onPress={onClose} style={styles.closeBtn}>
              <AppIcon name="close" size={20} color={ZP_COLORS.inkSecondary} />
            </TouchableOpacity>
          </View>

          <View style={styles.optimalCard}>
            <View style={styles.optimalTop}>
              <Badge label={`Est. ~${estPct.toFixed(1)}% savings`} tone="green" />
              <Text style={styles.fileCountTxt}>
                {result.file_count} files ({formatBytes(totalFolderBytes)})
              </Text>
            </View>
            <Text style={styles.optimalBig}>
              {selectedList.length} selected ({formatBytes(selectedBytes)})
            </Text>
            <Text style={styles.optimalMeta}>
              Estimated space saved: ~{formatBytes(estSavedBytes)} • Saved in 10 MB batches
            </Text>
          </View>

          <View style={styles.selectToolbar}>
            <TouchableOpacity onPress={selectAllNew} style={styles.toolLink}>
              <Text style={styles.toolLinkTxt}>Select Unsaved</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={clearSelection} style={styles.toolLink}>
              <Text style={[styles.toolLinkTxt, { color: ZP_COLORS.inkSecondary }]}>Clear</Text>
            </TouchableOpacity>
          </View>

          <ScrollView style={styles.fileList} contentContainerStyle={{ gap: 8, paddingBottom: 8 }}>
            {scannedFiles.map((f) => {
              const alreadySaved = existingMap.get(f.name) === f.size;
              const checked = selectedSet.has(f.name);
              return (
                <TouchableOpacity
                  key={f.name}
                  style={[styles.fileRow, alreadySaved && styles.fileRowSaved]}
                  onPress={() => toggleFile(f.name)}
                  activeOpacity={0.75}
                >
                  <AppIcon
                    name={checked ? 'checkbox' : 'square-outline'}
                    size={21}
                    color={checked ? ZP_COLORS.blue : ZP_COLORS.inkMuted}
                  />
                  <View style={{ flex: 1 }}>
                    <Text style={styles.fileName} numberOfLines={1}>
                      {f.name}
                    </Text>
                    <Text style={styles.fileSize}>{formatBytes(f.size)}</Text>
                  </View>
                  {alreadySaved ? <Badge label="Saved" tone="neutral" /> : null}
                </TouchableOpacity>
              );
            })}
          </ScrollView>

          <PrimaryButton
            label={
              selectedList.length > 0
                ? `Save ${selectedList.length} Files (${formatBytes(selectedBytes)})`
                : 'Select at least 1 file'
            }
            icon="save-outline"
            disabled={selectedList.length === 0}
            onPress={() => onSaveSelected(selectedList)}
            style={{ marginTop: 12 }}
          />
        </View>
      </View>
    </Modal>
  );
};

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(32, 33, 36, 0.45)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: ZP_COLORS.white,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    paddingHorizontal: 20,
    paddingTop: 12,
    paddingBottom: 24,
    maxHeight: '86%',
    borderTopWidth: 1,
    borderColor: ZP_COLORS.border,
  },
  handle: {
    alignSelf: 'center',
    width: 38,
    height: 4,
    borderRadius: 2,
    backgroundColor: ZP_COLORS.borderStrong,
    marginBottom: 14,
  },
  headerRow: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 12,
  },
  title: {
    color: ZP_COLORS.ink,
    fontSize: 18,
    fontWeight: '800',
  },
  subPath: {
    color: ZP_COLORS.inkSecondary,
    fontSize: 12,
    marginTop: 2,
  },
  closeBtn: {
    padding: 8,
    borderRadius: 20,
    backgroundColor: ZP_COLORS.surface,
  },
  optimalCard: {
    backgroundColor: ZP_COLORS.greenLight,
    borderRadius: 14,
    borderWidth: 1,
    borderColor: ZP_COLORS.greenBorder,
    padding: 14,
    marginBottom: 10,
  },
  optimalTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 6,
  },
  fileCountTxt: {
    color: ZP_COLORS.green,
    fontSize: 12,
    fontWeight: '700',
  },
  optimalBig: {
    color: ZP_COLORS.green,
    fontSize: 18,
    fontWeight: '800',
  },
  optimalMeta: {
    color: ZP_COLORS.inkSecondary,
    fontSize: 11,
    fontWeight: '600',
    marginTop: 3,
  },
  selectToolbar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    marginBottom: 8,
    paddingHorizontal: 2,
  },
  toolLink: {
    paddingVertical: 4,
  },
  toolLinkTxt: {
    fontSize: 12,
    fontWeight: '700',
    color: ZP_COLORS.blueDark,
  },
  fileList: {
    maxHeight: 280,
  },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    padding: 10,
    borderRadius: 12,
    backgroundColor: ZP_COLORS.bg,
    borderWidth: 1,
    borderColor: ZP_COLORS.border,
  },
  fileRowSaved: {
    opacity: 0.7,
  },
  fileName: {
    fontSize: 13,
    fontWeight: '700',
    color: ZP_COLORS.ink,
  },
  fileSize: {
    fontSize: 11,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
    marginTop: 1,
  },
});
