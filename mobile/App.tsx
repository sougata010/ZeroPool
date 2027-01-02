import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Animated,
  FlatList,
  Image,
  Modal,
  PermissionsAndroid,
  Platform,
  SafeAreaView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { StatusBar } from 'expo-status-bar';
import {
  DirectoryListing,
  DriveClient,
  DriveFileItem,
  DriveStats,
  formatBytes,
  OptimizeResult,
  WRAP_LABELS,
} from './src/api';
import { ScanningOverlay } from './src/components/ScanningOverlay';
import { StrategySearchModal } from './src/components/StrategySearchModal';

const client = new DriveClient();

type TabMode = 'vault' | 'browse';
type CategoryFilter = 'all' | 'docs' | 'images' | 'binaries' | 'text';

const CATEGORY_CHIPS: Array<{ key: CategoryFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'docs', label: 'Docs & PDFs' },
  { key: 'images', label: 'Images' },
  { key: 'binaries', label: 'Binaries' },
  { key: 'text', label: 'Text' },
];

function getExtBadge(name: string): { tag: string; bg: string; fg: string } {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return { tag: 'PDF', bg: '#FCE8E6', fg: '#C5221F' };
  if (lower.endsWith('.doc') || lower.endsWith('.docx')) return { tag: 'DOC', bg: '#E8F0FE', fg: '#1967D2' };
  if (lower.match(/\.(png|jpg|jpeg|webp|bmp)$/)) return { tag: 'IMG', bg: '#E6F4EA', fg: '#137333' };
  if (lower.match(/\.(exe|dll|so|apk)$/)) return { tag: 'BIN', bg: '#FEF7E0', fg: '#B06000' };
  return { tag: 'TXT', bg: '#F1F3F4', fg: '#5F6368' };
}

function matchesCategory(name: string, cat: CategoryFilter): boolean {
  if (cat === 'all') return true;
  const lower = name.toLowerCase();
  if (cat === 'docs') return /\.(pdf|doc|docx|xlsx|pptx|odt)$/.test(lower);
  if (cat === 'images') return /\.(png|jpg|jpeg|webp|bmp|gif)$/.test(lower);
  if (cat === 'binaries') return /\.(exe|dll|so|apk|bin)$/.test(lower);
  return /\.(txt|md|json|csv|xml|py|ts|js|log)$/.test(lower);
}

export default function App() {
  const [tab, setTab] = useState<TabMode>('vault');
  const [category, setCategory] = useState<CategoryFilter>('all');
  const [stats, setStats] = useState<DriveStats | null>(null);
  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [nativeNote, setNativeNote] = useState<string | null>(null);
  const [hasStoragePerm, setHasStoragePerm] = useState(true);
  const [rootStorage, setRootStorage] = useState('/storage/emulated/0');
  const [listing, setListing] = useState<DirectoryListing | null>(null);

  const [query, setQuery] = useState('');
  const [scanning, setScanning] = useState(false);
  const [scanTitle, setScanTitle] = useState('Analyzing Files');
  const [estimateResult, setEstimateResult] = useState<OptimizeResult | null>(null);
  const [estimateOpen, setEstimateOpen] = useState(false);
  const [previewItem, setPreviewItem] = useState<{ name: string; text: string; size: number } | null>(null);
  const [editText, setEditText] = useState('');

  const barAnim = useRef(new Animated.Value(0)).current;

  const requestRuntimePermissions = useCallback(async () => {
    if (Platform.OS !== 'android') return;
    try {
      await PermissionsAndroid.requestMultiple([
        PermissionsAndroid.PERMISSIONS.READ_EXTERNAL_STORAGE,
        PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE,
      ]);
    } catch {
      // Ignore on newer API levels where MANAGE_EXTERNAL_STORAGE applies
    }
  }, []);

  const refreshVault = useCallback(async () => {
    try {
      const nst = await client.getNativeStatus();
      if (nst) {
        setHasStoragePerm(nst.hasStoragePermission);
        if (nst.rootStorage) setRootStorage(nst.rootStorage);
        if (!nst.nativeLoaded) {
          setNativeNote(nst.loadError || 'Native engine unavailable');
          return;
        }
      }
      setNativeNote(null);
      const [st, list] = await Promise.all([client.getStats(), client.listFiles()]);
      setStats(st);
      setFiles(list);
      Animated.timing(barAnim, {
        toValue: Math.max(0, Math.min(100, st.savings_pct)),
        duration: 500,
        useNativeDriver: false,
      }).start();
    } catch {
      // Empty vault state
    }
  }, [barAnim]);

  const loadFolder = useCallback(async (dirPath = '') => {
    try {
      const nst = await client.getNativeStatus();
      if (nst) {
        setHasStoragePerm(nst.hasStoragePermission);
        if (nst.rootStorage) setRootStorage(nst.rootStorage);
      }
      const dir = await client.listDirectory(dirPath);
      setListing(dir);
    } catch (e: unknown) {
      Alert.alert('Folder Access', e instanceof Error ? e.message : 'Unable to read folder');
    }
  }, []);

  useEffect(() => {
    requestRuntimePermissions().then(() => {
      refreshVault();
      loadFolder('');
    });
  }, [requestRuntimePermissions, refreshVault, loadFolder]);

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files.filter((f) => {
      if (!matchesCategory(f.name, category)) return false;
      if (q && !f.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [files, category, query]);

  const handleScanFolder = async (targetPath: string) => {
    if (!hasStoragePerm) {
      Alert.alert(
        'Storage Permission Needed',
        'ZeroPool needs storage access to scan folders on your phone.',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Grant Access',
            onPress: async () => {
              await client.requestStoragePermission();
              setTimeout(() => loadFolder(targetPath), 1200);
            },
          },
        ]
      );
      return;
    }
    setScanTitle('Searching Optimal Strategy');
    setScanning(true);
    try {
      const res = await client.optimizeFolder(targetPath);
      setEstimateResult(res);
      setEstimateOpen(true);
    } catch (e: unknown) {
      Alert.alert('Scan Error', e instanceof Error ? e.message : 'Could not scan folder');
    } finally {
      setScanning(false);
    }
  };

  const handleMergeFolder = async (universal: boolean) => {
    if (!listing) return;
    setEstimateOpen(false);
    setScanTitle('Merging into ZeroPool');
    setScanning(true);
    try {
      await client.addFolder(listing.current, universal);
      await refreshVault();
      setTab('vault');
    } finally {
      setScanning(false);
    }
  };

  const handleOpenFile = async (name: string) => {
    try {
      const res = await client.readFile(name);
      setPreviewItem({ name: res.name, text: res.preview, size: res.size });
      setEditText(res.preview);
    } catch (e: unknown) {
      Alert.alert('Read Error', e instanceof Error ? e.message : 'Unable to read file');
    }
  };

  const handleSaveModify = async () => {
    if (!previewItem) return;
    setScanTitle('Updating Page Table');
    setScanning(true);
    try {
      await client.modifyTextFile(previewItem.name, editText);
      setPreviewItem(null);
      await refreshVault();
    } finally {
      setScanning(false);
    }
  };

  const handleDelete = async (name: string) => {
    await client.deleteFile(name);
    await refreshVault();
  };

  const handleGc = async () => {
    setScanTitle('Reclaiming Unused Space');
    setScanning(true);
    try {
      const freed = await client.runGc();
      await refreshVault();
      Alert.alert('Space Reclaimed', `Freed ${formatBytes(freed)} from pool.bin`);
    } finally {
      setScanning(false);
    }
  };

  const savedWidth = barAnim.interpolate({
    inputRange: [0, 100],
    outputRange: ['0%', '100%'],
  });

  const quickFolders = [
    { label: 'Downloads', path: `${rootStorage}/Download` },
    { label: 'Documents', path: `${rootStorage}/Documents` },
    { label: 'Pictures', path: `${rootStorage}/Pictures` },
    { label: 'DCIM', path: `${rootStorage}/DCIM` },
  ];

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="dark" />

      {/* Top Brand Header */}
      <View style={styles.header}>
        <View style={styles.brandRow}>
          <Image source={require('./assets/logo.png')} style={styles.logo} />
          <View>
            <Text style={styles.brandTitle}>ZeroPool</Text>
            <Text style={styles.brandSub}>Offline Union-Pool Drive</Text>
          </View>
        </View>
        <View style={styles.offlinePill}>
          <View style={styles.offlineDot} />
          <Text style={styles.offlineTxt}>On-Device</Text>
        </View>
      </View>

      {nativeNote ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerTxt}>Engine Notice: {nativeNote}</Text>
        </View>
      ) : null}

      {tab === 'vault' ? (
        <View style={{ flex: 1 }}>
          {/* Google-Files-style Segmented Storage Card */}
          <View style={styles.storageCard}>
            <View style={styles.storageTop}>
              <View>
                <Text style={styles.storageLabel}>Vault Storage</Text>
                <Text style={styles.storageUsed}>
                  {formatBytes((stats?.pool_bytes ?? 0) + (stats?.index_bytes ?? 0))}{' '}
                  <Text style={styles.storageOf}>of {formatBytes(stats?.raw_total_bytes ?? 0)} raw</Text>
                </Text>
              </View>
              <View style={styles.savedPill}>
                <Text style={styles.savedPillTxt}>
                  {stats ? `${stats.savings_pct.toFixed(1)}% saved` : '0.0% saved'}
                </Text>
              </View>
            </View>

            <View style={styles.segTrack}>
              <Animated.View style={[styles.segSaved, { width: savedWidth }]} />
            </View>

            <View style={styles.legendRow}>
              <Text style={styles.legendItem}>Pool: {formatBytes(stats?.pool_bytes ?? 0)}</Text>
              <Text style={styles.legendItem}>Table: {formatBytes(stats?.index_bytes ?? 0)}</Text>
              <Text style={styles.legendItem}>{stats?.file_count ?? 0} files</Text>
            </View>

            {(stats?.reclaimable_bytes ?? 0) > 0 ? (
              <TouchableOpacity style={styles.gcPill} onPress={handleGc}>
                <Text style={styles.gcPillTxt}>
                  Clean up {formatBytes(stats?.reclaimable_bytes ?? 0)} unused blocks
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>

          {/* Search & Category Chips */}
          <TextInput
            style={styles.searchBar}
            value={query}
            onChangeText={setQuery}
            placeholder="Search in ZeroPool…"
            placeholderTextColor="#80868B"
          />

          <View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipsRow}>
              {CATEGORY_CHIPS.map((c) => {
                const active = category === c.key;
                return (
                  <TouchableOpacity
                    key={c.key}
                    style={[styles.chip, active && styles.chipActive]}
                    onPress={() => setCategory(c.key)}
                  >
                    <Text style={[styles.chipTxt, active && styles.chipTxtActive]}>{c.label}</Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>

          <FlatList
            data={filteredFiles}
            keyExtractor={(item) => item.name}
            contentContainerStyle={{ paddingBottom: 90 }}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Text style={styles.emptyTitle}>Your ZeroPool Vault is empty</Text>
                <Text style={styles.emptySub}>
                  Switch to Browse to pick a folder on your phone and see how much space you can save.
                </Text>
                <TouchableOpacity style={styles.emptyBtn} onPress={() => setTab('browse')}>
                  <Text style={styles.emptyBtnTxt}>Browse Phone Folders</Text>
                </TouchableOpacity>
              </View>
            }
            renderItem={({ item }) => {
              const badge = getExtBadge(item.name);
              return (
                <View style={styles.fileRow}>
                  <View style={[styles.typeBadge, { backgroundColor: badge.bg }]}>
                    <Text style={[styles.typeBadgeTxt, { color: badge.fg }]}>{badge.tag}</Text>
                  </View>
                  <TouchableOpacity style={styles.fileInfo} onPress={() => handleOpenFile(item.name)}>
                    <Text style={styles.fileName} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={styles.fileMeta}>
                      {formatBytes(item.original_size)} • {WRAP_LABELS[item.wrap_mode] ?? 'RAW'} •{' '}
                      {item.segment_count} block(s)
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity style={styles.delBtn} onPress={() => handleDelete(item.name)}>
                    <Text style={styles.delTxt}>Delete</Text>
                  </TouchableOpacity>
                </View>
              );
            }}
          />
        </View>
      ) : (
        /* Browse Tab — Permission-First On-Device Folder Picker */
        <View style={{ flex: 1 }}>
          {!hasStoragePerm ? (
            <View style={styles.permCard}>
              <Text style={styles.permTitle}>Allow Folder Access</Text>
              <Text style={styles.permSub}>
                ZeroPool needs storage permission to browse your Downloads, Documents, and Photos offline.
              </Text>
              <TouchableOpacity
                style={styles.permBtn}
                onPress={async () => {
                  await client.requestStoragePermission();
                  setTimeout(() => loadFolder(''), 1200);
                }}
              >
                <Text style={styles.permBtnTxt}>Grant Storage Permission</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          <View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} style={styles.chipsRow}>
              {quickFolders.map((qf) => (
                <TouchableOpacity
                  key={qf.label}
                  style={styles.quickChip}
                  onPress={() => loadFolder(qf.path)}
                >
                  <Text style={styles.quickChipTxt}>{qf.label}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>

          <View style={styles.pathBar}>
            {listing?.parent ? (
              <TouchableOpacity style={styles.upBtn} onPress={() => loadFolder(listing.parent)}>
                <Text style={styles.upTxt}>↑ Back</Text>
              </TouchableOpacity>
            ) : null}
            <Text style={styles.pathTxt} numberOfLines={1}>
              {listing?.current || rootStorage}
            </Text>
            <TouchableOpacity
              style={styles.scanBtn}
              onPress={() => handleScanFolder(listing?.current || rootStorage)}
            >
              <Text style={styles.scanBtnTxt}>Scan & Save</Text>
            </TouchableOpacity>
          </View>

          <FlatList
            data={listing?.folders ?? []}
            keyExtractor={(item) => item.path}
            contentContainerStyle={{ paddingBottom: 90 }}
            ListEmptyComponent={
              <Text style={styles.emptySub}>
                No subfolders here. Tap "Scan & Save" above to check savings for files in this folder.
              </Text>
            }
            renderItem={({ item }) => (
              <TouchableOpacity style={styles.folderRow} onPress={() => loadFolder(item.path)}>
                <View style={styles.folderIconBox}>
                  <Text style={styles.folderIconTxt}>DIR</Text>
                </View>
                <Text style={styles.folderName} numberOfLines={1}>
                  {item.name}
                </Text>
                <Text style={styles.chevron}>›</Text>
              </TouchableOpacity>
            )}
          />
        </View>
      )}

      {/* Bottom Tab Bar */}
      <View style={styles.bottomBar}>
        <TouchableOpacity
          style={[styles.tabBtn, tab === 'vault' && styles.tabBtnActive]}
          onPress={() => setTab('vault')}
        >
          <Text style={[styles.tabTxt, tab === 'vault' && styles.tabTxtActive]}>Vault</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tabBtn, tab === 'browse' && styles.tabBtnActive]}
          onPress={() => {
            setTab('browse');
            loadFolder(listing?.current || '');
          }}
        >
          <Text style={[styles.tabTxt, tab === 'browse' && styles.tabTxtActive]}>Browse Folders</Text>
        </TouchableOpacity>
      </View>

      <ScanningOverlay visible={scanning} title={scanTitle} />

      <StrategySearchModal
        visible={estimateOpen}
        folderPath={listing?.current || rootStorage}
        result={estimateResult}
        onClose={() => setEstimateOpen(false)}
        onMerge={handleMergeFolder}
      />

      <Modal visible={previewItem !== null} animationType="slide" transparent>
        <View style={styles.modalBack}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{previewItem?.name}</Text>
            <Text style={styles.modalSub}>{formatBytes(previewItem?.size ?? 0)} • Direct Read</Text>
            <TextInput
              style={styles.editor}
              value={editText}
              onChangeText={setEditText}
              multiline
            />
            <View style={styles.modalActions}>
              <TouchableOpacity style={styles.cancelBtn} onPress={() => setPreviewItem(null)}>
                <Text style={styles.cancelTxt}>Close</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.saveBtn} onPress={handleSaveModify}>
                <Text style={styles.saveTxt}>Save Changes</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#F6F8FC', paddingHorizontal: 16 },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingVertical: 14,
  },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  logo: { width: 38, height: 38, borderRadius: 10 },
  brandTitle: { color: '#1F2937', fontSize: 20, fontWeight: '800' },
  brandSub: { color: '#5F6368', fontSize: 11 },
  offlinePill: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#E6F4EA',
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderRadius: 20,
    gap: 5,
  },
  offlineDot: { width: 7, height: 7, borderRadius: 4, backgroundColor: '#1E8E3E' },
  offlineTxt: { color: '#137333', fontSize: 11, fontWeight: '700' },
  errorBanner: {
    backgroundColor: '#FCE8E6',
    borderRadius: 12,
    padding: 10,
    marginBottom: 10,
  },
  errorBannerTxt: { color: '#C5221F', fontSize: 12, fontWeight: '600' },
  storageCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 16,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  storageTop: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  storageLabel: { color: '#5F6368', fontSize: 12, fontWeight: '600' },
  storageUsed: { color: '#1F2937', fontSize: 20, fontWeight: '800', marginTop: 2 },
  storageOf: { color: '#5F6368', fontSize: 13, fontWeight: '500' },
  savedPill: { backgroundColor: '#E6F4EA', paddingHorizontal: 10, paddingVertical: 5, borderRadius: 12 },
  savedPillTxt: { color: '#137333', fontWeight: '800', fontSize: 13 },
  segTrack: { height: 8, backgroundColor: '#E8F0FE', borderRadius: 4, overflow: 'hidden', marginBottom: 10 },
  segSaved: { height: 8, backgroundColor: '#1E8E3E', borderRadius: 4 },
  legendRow: { flexDirection: 'row', justifyContent: 'space-between' },
  legendItem: { color: '#5F6368', fontSize: 12 },
  gcPill: {
    marginTop: 12,
    backgroundColor: '#FEF7E0',
    borderRadius: 10,
    paddingVertical: 8,
    alignItems: 'center',
  },
  gcPillTxt: { color: '#B06000', fontWeight: '700', fontSize: 12 },
  searchBar: {
    backgroundColor: '#FFFFFF',
    color: '#1F2937',
    borderRadius: 24,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 10,
  },
  chipsRow: { marginBottom: 10 },
  chip: {
    backgroundColor: '#FFFFFF',
    borderWidth: 1,
    borderColor: '#DADCE0',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 18,
    marginRight: 8,
  },
  chipActive: { backgroundColor: '#E8F0FE', borderColor: '#1A73E8' },
  chipTxt: { color: '#5F6368', fontSize: 12, fontWeight: '600' },
  chipTxtActive: { color: '#1A73E8', fontWeight: '700' },
  emptyBox: { alignItems: 'center', paddingVertical: 40, paddingHorizontal: 20 },
  emptyTitle: { color: '#1F2937', fontSize: 16, fontWeight: '700', marginBottom: 6 },
  emptySub: { color: '#5F6368', fontSize: 13, textAlign: 'center', lineHeight: 19, marginBottom: 14 },
  emptyBtn: { backgroundColor: '#1A73E8', paddingHorizontal: 18, paddingVertical: 11, borderRadius: 20 },
  emptyBtnTxt: { color: '#FFF', fontWeight: '700', fontSize: 13 },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 12,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  typeBadge: { width: 40, height: 40, borderRadius: 10, justifyContent: 'center', alignItems: 'center', marginRight: 12 },
  typeBadgeTxt: { fontSize: 11, fontWeight: '800' },
  fileInfo: { flex: 1 },
  fileName: { color: '#1F2937', fontWeight: '600', fontSize: 14 },
  fileMeta: { color: '#5F6368', fontSize: 11, marginTop: 2 },
  delBtn: { paddingHorizontal: 10, paddingVertical: 6 },
  delTxt: { color: '#C5221F', fontWeight: '600', fontSize: 12 },
  permCard: {
    backgroundColor: '#FEF7E0',
    borderRadius: 16,
    padding: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#FDE293',
  },
  permTitle: { color: '#B06000', fontWeight: '700', fontSize: 14 },
  permSub: { color: '#5F6368', fontSize: 12, marginTop: 2, marginBottom: 10 },
  permBtn: { backgroundColor: '#1A73E8', borderRadius: 10, paddingVertical: 9, alignItems: 'center' },
  permBtnTxt: { color: '#FFF', fontWeight: '700', fontSize: 13 },
  quickChip: {
    backgroundColor: '#E8F0FE',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
    marginRight: 8,
  },
  quickChipTxt: { color: '#1967D2', fontWeight: '700', fontSize: 12 },
  pathBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 8,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    gap: 8,
  },
  upBtn: { backgroundColor: '#F1F3F4', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8 },
  upTxt: { color: '#1F2937', fontWeight: '700', fontSize: 12 },
  pathTxt: { flex: 1, color: '#5F6368', fontSize: 12 },
  scanBtn: { backgroundColor: '#1A73E8', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10 },
  scanBtnTxt: { color: '#FFF', fontWeight: '700', fontSize: 12 },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 12,
    marginBottom: 8,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  folderIconBox: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: '#E8F0FE',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  folderIconTxt: { color: '#1A73E8', fontWeight: '800', fontSize: 10 },
  folderName: { flex: 1, color: '#1F2937', fontWeight: '600', fontSize: 14 },
  chevron: { color: '#80868B', fontSize: 20, fontWeight: '600' },
  bottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    paddingVertical: 10,
    paddingHorizontal: 16,
    gap: 10,
  },
  tabBtn: { flex: 1, paddingVertical: 10, borderRadius: 20, alignItems: 'center' },
  tabBtnActive: { backgroundColor: '#E8F0FE' },
  tabTxt: { color: '#5F6368', fontWeight: '600', fontSize: 13 },
  tabTxtActive: { color: '#1A73E8', fontWeight: '700' },
  modalBack: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.45)', justifyContent: 'center', padding: 18 },
  modalCard: { backgroundColor: '#FFFFFF', borderRadius: 20, padding: 18 },
  modalTitle: { color: '#1F2937', fontSize: 16, fontWeight: '700' },
  modalSub: { color: '#1A73E8', fontSize: 12, marginBottom: 10 },
  editor: {
    backgroundColor: '#F8FAFC',
    color: '#1F2937',
    borderRadius: 12,
    padding: 12,
    height: 180,
    textAlignVertical: 'top',
    fontSize: 13,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    marginBottom: 12,
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  cancelBtn: { paddingHorizontal: 14, paddingVertical: 10 },
  cancelTxt: { color: '#5F6368', fontWeight: '600' },
  saveBtn: { backgroundColor: '#1A73E8', paddingHorizontal: 16, paddingVertical: 10, borderRadius: 12 },
  saveTxt: { color: '#FFFFFF', fontWeight: '700' },
});
