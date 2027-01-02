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

type TabMode = 'vault' | 'browse' | 'settings';
type EngineMode = 'auto' | 'zero_decode' | 'solid_lzma';
type CategoryFilter = 'all' | 'docs' | 'images' | 'binaries' | 'text';

const CATEGORY_CHIPS: Array<{ key: CategoryFilter; label: string }> = [
  { key: 'all', label: 'All' },
  { key: 'docs', label: 'Docs & PDF' },
  { key: 'images', label: 'Images' },
  { key: 'binaries', label: 'Apps & Bin' },
  { key: 'text', label: 'Text' },
];

function getExtBadge(name: string): { tag: string; bg: string; fg: string } {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return { tag: 'PDF', bg: '#FEE2E2', fg: '#B91C1C' };
  if (lower.endsWith('.doc') || lower.endsWith('.docx')) return { tag: 'DOC', bg: '#DBEAFE', fg: '#1D4ED8' };
  if (lower.match(/\.(png|jpg|jpeg|webp|bmp)$/)) return { tag: 'IMG', bg: '#DCFCE7', fg: '#15803D' };
  if (lower.match(/\.(exe|dll|so|apk)$/)) return { tag: 'BIN', bg: '#FEF3C7', fg: '#B45309' };
  return { tag: 'TXT', bg: '#F3F4F6', fg: '#4B5563' };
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
  const [engineMode, setEngineMode] = useState<EngineMode>('auto');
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
  const [selectedFile, setSelectedFile] = useState<DriveFileItem | null>(null);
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
      // Handled via MANAGE_EXTERNAL_STORAGE on Android 11+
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
        duration: 450,
        useNativeDriver: false,
      }).start();
    } catch {
      // Empty initial vault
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
        'Allow Storage Access',
        'ZeroPool needs storage access to scan folders on your phone.',
        [
          { text: 'Cancel', style: 'cancel' },
          {
            text: 'Open Settings',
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
      if (engineMode === 'zero_decode') {
        const zd = res.strategies.filter((s) => s.name.startsWith('zero_decode'));
        const bestZd = zd[0] ?? res.strategies[0];
        if (bestZd) {
          res.optimal_strategy = bestZd.name;
          res.optimal_bytes = bestZd.archive_bytes;
          res.optimal_saved_bytes = bestZd.saved_bytes;
          res.optimal_savings_pct = bestZd.savings_pct;
          res.strategies = res.strategies.map((s) => ({ ...s, is_optimal: s.name === bestZd.name }));
        }
      }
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
    setSelectedFile(null);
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
    setSelectedFile(null);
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

  const storedBytes = (stats?.pool_bytes ?? 0) + (stats?.index_bytes ?? 0);
  const savedBytes = Math.max(0, (stats?.raw_total_bytes ?? 0) - storedBytes);

  const quickFolders = [
    { label: 'Downloads', path: `${rootStorage}/Download` },
    { label: 'Documents', path: `${rootStorage}/Documents` },
    { label: 'Pictures', path: `${rootStorage}/Pictures` },
    { label: 'DCIM', path: `${rootStorage}/DCIM` },
  ];

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar style="dark" />

      <View style={styles.header}>
        <View style={styles.brandRow}>
          <Image source={require('./assets/logo.png')} style={styles.logo} />
          <View>
            <Text style={styles.brandTitle}>ZeroPool</Text>
            <Text style={styles.brandSub}>On-Device Storage Vault</Text>
          </View>
        </View>
        <TouchableOpacity style={styles.scanHeaderBtn} onPress={() => setTab('browse')}>
          <Text style={styles.scanHeaderTxt}>+ Scan</Text>
        </TouchableOpacity>
      </View>

      {nativeNote ? (
        <View style={styles.errorBanner}>
          <Text style={styles.errorBannerTxt}>Engine Notice: {nativeNote}</Text>
        </View>
      ) : null}

      {tab === 'vault' ? (
        <View style={{ flex: 1 }}>
          <View style={styles.heroCard}>
            <View style={styles.heroRow}>
              <View style={styles.ringBadge}>
                <Text style={styles.ringPct}>{stats ? `${Math.round(stats.savings_pct)}%` : '0%'}</Text>
                <Text style={styles.ringLabel}>SAVED</Text>
              </View>
              <View style={{ flex: 1 }}>
                <Text style={styles.heroHeadline}>{formatBytes(savedBytes)} saved</Text>
                <Text style={styles.heroSub}>
                  {formatBytes(storedBytes)} used for {formatBytes(stats?.raw_total_bytes ?? 0)} of files
                </Text>
                <View style={styles.segTrack}>
                  <Animated.View style={[styles.segSaved, { width: savedWidth }]} />
                </View>
                <View style={styles.heroMetaRow}>
                  <Text style={styles.heroMeta}>{stats?.file_count ?? 0} files</Text>
                  <Text style={styles.heroMeta}>Pool {formatBytes(stats?.pool_bytes ?? 0)}</Text>
                </View>
              </View>
            </View>

            {(stats?.reclaimable_bytes ?? 0) > 0 ? (
              <TouchableOpacity style={styles.gcPill} onPress={handleGc}>
                <Text style={styles.gcPillTxt}>
                  Clean up {formatBytes(stats?.reclaimable_bytes ?? 0)} unused blocks
                </Text>
              </TouchableOpacity>
            ) : null}
          </View>

          <TextInput
            style={styles.searchBar}
            value={query}
            onChangeText={setQuery}
            placeholder="Search files in vault…"
            placeholderTextColor="#9CA3AF"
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
            contentContainerStyle={{ paddingBottom: 88 }}
            ListEmptyComponent={
              <View style={styles.emptyBox}>
                <Image source={require('./assets/logo.png')} style={styles.emptyLogo} />
                <Text style={styles.emptyTitle}>No files in ZeroPool yet</Text>
                <Text style={styles.emptySub}>
                  Pick a folder like Downloads or Documents to see how much space ZeroPool can save.
                </Text>
                <TouchableOpacity style={styles.emptyBtn} onPress={() => setTab('browse')}>
                  <Text style={styles.emptyBtnTxt}>Choose a Folder</Text>
                </TouchableOpacity>
              </View>
            }
            renderItem={({ item }) => {
              const badge = getExtBadge(item.name);
              return (
                <TouchableOpacity style={styles.fileRow} onPress={() => handleOpenFile(item.name)}>
                  <View style={[styles.typeBadge, { backgroundColor: badge.bg }]}>
                    <Text style={[styles.typeBadgeTxt, { color: badge.fg }]}>{badge.tag}</Text>
                  </View>
                  <View style={styles.fileInfo}>
                    <Text style={styles.fileName} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={styles.fileMeta}>
                      {formatBytes(item.original_size)} • {WRAP_LABELS[item.wrap_mode] ?? 'RAW'} •{' '}
                      {item.segment_count} blk
                    </Text>
                  </View>
                  <TouchableOpacity style={styles.moreBtn} onPress={() => setSelectedFile(item)}>
                    <Text style={styles.moreTxt}>•••</Text>
                  </TouchableOpacity>
                </TouchableOpacity>
              );
            }}
          />
        </View>
      ) : tab === 'browse' ? (
        <View style={{ flex: 1 }}>
          {!hasStoragePerm ? (
            <View style={styles.permCard}>
              <Text style={styles.permTitle}>Storage permission required</Text>
              <Text style={styles.permSub}>
                Allow ZeroPool to browse your folders so you can pick Downloads, Documents, or Photos directly.
              </Text>
              <TouchableOpacity
                style={styles.permBtn}
                onPress={async () => {
                  await client.requestStoragePermission();
                  setTimeout(() => loadFolder(''), 1200);
                }}
              >
                <Text style={styles.permBtnTxt}>Grant Storage Access</Text>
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
                <Text style={styles.upTxt}>‹ Back</Text>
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
            contentContainerStyle={{ paddingBottom: 88 }}
            ListEmptyComponent={
              <Text style={styles.emptySub}>
                No subfolders here. Tap "Scan & Save" to estimate savings for this folder.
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
      ) : (
        <ScrollView contentContainerStyle={{ paddingBottom: 96 }}>
          <View style={styles.heroCard}>
            <Text style={styles.settingsHeading}>Compression Engine</Text>
            <Text style={styles.settingsSub}>
              Choose how ZeroPool stores your files in the Union Pool.
            </Text>
            {(
              [
                {
                  key: 'auto',
                  title: 'Auto (Recommended)',
                  desc: 'Compares Pure A∪B and A∪B + LZMA2 and picks the highest savings.',
                },
                {
                  key: 'zero_decode',
                  title: 'Pure A∪B (Zero-Decode)',
                  desc: 'Raw Union Pool + direct pointer mapping. Zero decompression on read.',
                },
                {
                  key: 'solid_lzma',
                  title: 'A∪B + LZMA2 (Max Savings)',
                  desc: 'Deduplicates first via A∪B, then applies LZMA2 (18%–95% savings).',
                },
              ] as const
            ).map((opt) => {
              const active = engineMode === opt.key;
              return (
                <TouchableOpacity
                  key={opt.key}
                  style={[styles.settingOpt, active && styles.settingOptActive]}
                  onPress={() => setEngineMode(opt.key)}
                >
                  <Text style={[styles.settingTitle, active && { color: '#1D4ED8' }]}>
                    {opt.title} {active ? '✓' : ''}
                  </Text>
                  <Text style={styles.settingDesc}>{opt.desc}</Text>
                </TouchableOpacity>
              );
            })}
          </View>

          <View style={styles.heroCard}>
            <Text style={styles.settingsHeading}>Device Diagnostics</Text>
            <Text style={styles.diagLine}>App Version: ZeroPool 0.3.1</Text>
            <Text style={styles.diagLine}>
              Native Rust Core: {nativeNote ? `Error (${nativeNote})` : 'Loaded (arm64 / armv7)'}
            </Text>
            <Text style={styles.diagLine}>
              Storage Access: {hasStoragePerm ? 'Granted' : 'Not Granted'}
            </Text>
            {!hasStoragePerm ? (
              <TouchableOpacity
                style={[styles.permBtn, { marginTop: 10 }]}
                onPress={() => client.requestStoragePermission()}
              >
                <Text style={styles.permBtnTxt}>Grant Storage Access</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </ScrollView>
      )}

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
          <Text style={[styles.tabTxt, tab === 'browse' && styles.tabTxtActive]}>Browse</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tabBtn, tab === 'settings' && styles.tabBtnActive]}
          onPress={() => setTab('settings')}
        >
          <Text style={[styles.tabTxt, tab === 'settings' && styles.tabTxtActive]}>Settings</Text>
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

      {/* File Action Sheet */}
      <Modal visible={selectedFile !== null} animationType="fade" transparent>
        <TouchableOpacity style={styles.sheetBack} activeOpacity={1} onPress={() => setSelectedFile(null)}>
          <View style={styles.actionSheet}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {selectedFile?.name}
            </Text>
            <TouchableOpacity
              style={styles.sheetItem}
              onPress={() => selectedFile && handleOpenFile(selectedFile.name)}
            >
              <Text style={styles.sheetItemTxt}>Read / Edit</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={styles.sheetItem}
              onPress={() => selectedFile && handleDelete(selectedFile.name)}
            >
              <Text style={[styles.sheetItemTxt, { color: '#DC2626' }]}>Delete from Vault</Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </Modal>

      <Modal visible={previewItem !== null} animationType="slide" transparent>
        <View style={styles.modalBack}>
          <View style={styles.modalCard}>
            <Text style={styles.modalTitle}>{previewItem?.name}</Text>
            <Text style={styles.modalSub}>{formatBytes(previewItem?.size ?? 0)} • Direct Read</Text>
            <TextInput style={styles.editor} value={editText} onChangeText={setEditText} multiline />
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
  root: { flex: 1, backgroundColor: '#F3F6FB', paddingHorizontal: 16 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 14 },
  brandRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  logo: { width: 38, height: 38, borderRadius: 11 },
  brandTitle: { color: '#111827', fontSize: 20, fontWeight: '800', letterSpacing: -0.3 },
  brandSub: { color: '#6B7280', fontSize: 11, fontWeight: '500' },
  scanHeaderBtn: {
    backgroundColor: '#1A73E8',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 20,
  },
  scanHeaderTxt: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  errorBanner: { backgroundColor: '#FEE2E2', borderRadius: 12, padding: 10, marginBottom: 10 },
  errorBannerTxt: { color: '#B91C1C', fontSize: 12, fontWeight: '600' },
  heroCard: {
    backgroundColor: '#FFFFFF',
    borderRadius: 20,
    padding: 16,
    marginBottom: 12,
    elevation: 2,
    shadowColor: '#0F172A',
    shadowOpacity: 0.06,
    shadowRadius: 10,
  },
  heroRow: { flexDirection: 'row', alignItems: 'center', gap: 14 },
  ringBadge: {
    width: 68,
    height: 68,
    borderRadius: 34,
    borderWidth: 5,
    borderColor: '#16A34A',
    backgroundColor: '#F0FDF4',
    justifyContent: 'center',
    alignItems: 'center',
  },
  ringPct: { color: '#15803D', fontSize: 17, fontWeight: '800' },
  ringLabel: { color: '#16A34A', fontSize: 9, fontWeight: '800', letterSpacing: 0.5 },
  heroHeadline: { color: '#111827', fontSize: 18, fontWeight: '800' },
  heroSub: { color: '#6B7280', fontSize: 12, marginTop: 2, marginBottom: 8 },
  segTrack: { height: 7, backgroundColor: '#E5E7EB', borderRadius: 4, overflow: 'hidden', marginBottom: 6 },
  segSaved: { height: 7, backgroundColor: '#16A34A', borderRadius: 4 },
  heroMetaRow: { flexDirection: 'row', justifyContent: 'space-between' },
  heroMeta: { color: '#6B7280', fontSize: 11, fontWeight: '600' },
  gcPill: {
    marginTop: 12,
    backgroundColor: '#FEF3C7',
    borderRadius: 10,
    paddingVertical: 8,
    alignItems: 'center',
  },
  gcPillTxt: { color: '#B45309', fontWeight: '700', fontSize: 12 },
  searchBar: {
    backgroundColor: '#FFFFFF',
    color: '#111827',
    borderRadius: 14,
    paddingHorizontal: 14,
    paddingVertical: 10,
    marginBottom: 10,
    elevation: 1,
  },
  chipsRow: { marginBottom: 10 },
  chip: {
    backgroundColor: '#FFFFFF',
    paddingHorizontal: 14,
    paddingVertical: 7,
    borderRadius: 18,
    marginRight: 8,
  },
  chipActive: { backgroundColor: '#1A73E8' },
  chipTxt: { color: '#4B5563', fontSize: 12, fontWeight: '600' },
  chipTxtActive: { color: '#FFFFFF', fontWeight: '700' },
  emptyBox: { alignItems: 'center', paddingVertical: 36, paddingHorizontal: 24 },
  emptyLogo: { width: 56, height: 56, borderRadius: 16, marginBottom: 12, opacity: 0.9 },
  emptyTitle: { color: '#111827', fontSize: 16, fontWeight: '700', marginBottom: 6 },
  emptySub: { color: '#6B7280', fontSize: 13, textAlign: 'center', lineHeight: 19, marginBottom: 16 },
  emptyBtn: { backgroundColor: '#1A73E8', paddingHorizontal: 20, paddingVertical: 11, borderRadius: 22 },
  emptyBtnTxt: { color: '#FFF', fontWeight: '700', fontSize: 13 },
  fileRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 12,
    marginBottom: 8,
    elevation: 1,
  },
  typeBadge: { width: 42, height: 42, borderRadius: 11, justifyContent: 'center', alignItems: 'center', marginRight: 12 },
  typeBadgeTxt: { fontSize: 11, fontWeight: '800' },
  fileInfo: { flex: 1 },
  fileName: { color: '#111827', fontWeight: '600', fontSize: 14 },
  fileMeta: { color: '#6B7280', fontSize: 11, marginTop: 2 },
  moreBtn: { paddingHorizontal: 10, paddingVertical: 8 },
  moreTxt: { color: '#6B7280', fontWeight: '800', fontSize: 12 },
  permCard: {
    backgroundColor: '#FEF3C7',
    borderRadius: 16,
    padding: 14,
    marginBottom: 10,
  },
  permTitle: { color: '#92400E', fontWeight: '700', fontSize: 14 },
  permSub: { color: '#78350F', fontSize: 12, marginTop: 2, marginBottom: 10 },
  permBtn: { backgroundColor: '#1A73E8', borderRadius: 10, paddingVertical: 9, alignItems: 'center' },
  permBtnTxt: { color: '#FFF', fontWeight: '700', fontSize: 13 },
  quickChip: {
    backgroundColor: '#DBEAFE',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
    marginRight: 8,
  },
  quickChipTxt: { color: '#1D4ED8', fontWeight: '700', fontSize: 12 },
  pathBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 8,
    marginBottom: 10,
    elevation: 1,
    gap: 8,
  },
  upBtn: { backgroundColor: '#F3F4F6', paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8 },
  upTxt: { color: '#111827', fontWeight: '700', fontSize: 12 },
  pathTxt: { flex: 1, color: '#6B7280', fontSize: 12 },
  scanBtn: { backgroundColor: '#1A73E8', paddingHorizontal: 14, paddingVertical: 8, borderRadius: 10 },
  scanBtnTxt: { color: '#FFF', fontWeight: '700', fontSize: 12 },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#FFFFFF',
    borderRadius: 14,
    padding: 12,
    marginBottom: 8,
    elevation: 1,
  },
  folderIconBox: {
    width: 38,
    height: 38,
    borderRadius: 10,
    backgroundColor: '#DBEAFE',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 12,
  },
  folderIconTxt: { color: '#1D4ED8', fontWeight: '800', fontSize: 10 },
  folderName: { flex: 1, color: '#111827', fontWeight: '600', fontSize: 14 },
  chevron: { color: '#9CA3AF', fontSize: 20, fontWeight: '600' },
  bottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    backgroundColor: '#FFFFFF',
    borderTopWidth: 1,
    borderTopColor: '#E5E7EB',
    paddingVertical: 10,
    paddingHorizontal: 16,
    gap: 10,
  },
  tabBtn: { flex: 1, paddingVertical: 10, borderRadius: 20, alignItems: 'center' },
  tabBtnActive: { backgroundColor: '#DBEAFE' },
  tabTxt: { color: '#6B7280', fontWeight: '600', fontSize: 13 },
  tabTxtActive: { color: '#1D4ED8', fontWeight: '700' },
  sheetBack: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.4)', justifyContent: 'flex-end' },
  actionSheet: {
    backgroundColor: '#FFFFFF',
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    padding: 20,
  },
  sheetTitle: { color: '#111827', fontSize: 15, fontWeight: '700', marginBottom: 12 },
  sheetItem: { paddingVertical: 14, borderTopWidth: 1, borderTopColor: '#F3F4F6' },
  sheetItemTxt: { color: '#1F2937', fontSize: 15, fontWeight: '600' },
  modalBack: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.45)', justifyContent: 'center', padding: 18 },
  modalCard: { backgroundColor: '#FFFFFF', borderRadius: 20, padding: 18 },
  modalTitle: { color: '#111827', fontSize: 16, fontWeight: '700' },
  modalSub: { color: '#1A73E8', fontSize: 12, marginBottom: 10 },
  editor: {
    backgroundColor: '#F9FAFB',
    color: '#111827',
    borderRadius: 12,
    padding: 12,
    height: 180,
    textAlignVertical: 'top',
    fontSize: 13,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    marginBottom: 12,
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  cancelBtn: { paddingHorizontal: 14, paddingVertical: 10 },
  cancelTxt: { color: '#6B7280', fontWeight: '600' },
  saveBtn: { backgroundColor: '#1A73E8', paddingHorizontal: 16, paddingVertical: 10, borderRadius: 12 },
  saveTxt: { color: '#FFFFFF', fontWeight: '700' },
  settingsHeading: { color: '#111827', fontSize: 16, fontWeight: '800', marginBottom: 4 },
  settingsSub: { color: '#6B7280', fontSize: 12, marginBottom: 12 },
  settingOpt: {
    borderWidth: 1,
    borderColor: '#E5E7EB',
    borderRadius: 14,
    padding: 12,
    marginBottom: 8,
    backgroundColor: '#F9FAFB',
  },
  settingOptActive: { borderColor: '#1A73E8', backgroundColor: '#EFF6FF' },
  settingTitle: { color: '#111827', fontSize: 14, fontWeight: '700', marginBottom: 2 },
  settingDesc: { color: '#6B7280', fontSize: 12, lineHeight: 17 },
  diagLine: { color: '#4B5563', fontSize: 13, marginTop: 6 },
});
