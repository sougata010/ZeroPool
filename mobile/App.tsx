import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Alert,
  Dimensions,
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
import { MaterialIcons } from '@expo/vector-icons';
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
const screenWidth = Dimensions.get('window').width;

type TabMode = 'drive' | 'browse' | 'settings';
type EngineMode = 'auto' | 'zero_decode' | 'solid_lzma';

function getDriveIcon(name: string): { icon: keyof typeof MaterialIcons.glyphMap; color: string } {
  const lower = name.toLowerCase();
  if (lower.endsWith('.pdf')) return { icon: 'picture-as-pdf', color: '#ea4335' };
  if (lower.endsWith('.doc') || lower.endsWith('.docx')) return { icon: 'description', color: '#4285f4' };
  if (lower.endsWith('.xls') || lower.endsWith('.xlsx') || lower.endsWith('.csv'))
    return { icon: 'table-chart', color: '#34a853' };
  if (lower.match(/\.(png|jpg|jpeg|webp|bmp|gif)$/)) return { icon: 'image', color: '#4285f4' };
  if (lower.match(/\.(exe|dll|so|apk)$/)) return { icon: 'android', color: '#fbbc04' };
  return { icon: 'insert-drive-file', color: '#5f6368' };
}

export default function App() {
  const [tab, setTab] = useState<TabMode>('drive');
  const [isGridView, setIsGridView] = useState(false);
  const [engineMode, setEngineMode] = useState<EngineMode>('auto');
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
    } catch {
      // Empty initial drive
    }
  }, []);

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
    if (!q) return files;
    return files.filter((f) => f.name.toLowerCase().includes(q));
  }, [files, query]);

  const handleScanFolder = async (targetPath: string) => {
    if (!hasStoragePerm) {
      Alert.alert(
        'Allow Storage Access',
        'ZeroPool needs storage permission to scan folders on your device.',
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
    setScanTitle('Scanning Folder');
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

  const handleMergeFolder = () => {
    const targetFolder = listing?.current || rootStorage;
    setEstimateOpen(false);
    setTimeout(async () => {
      setScanTitle('Saving into ZeroPool');
      setScanning(true);
      try {
        const res = await client.addFolder(targetFolder, true);
        await refreshVault();
        setTab('drive');
        Alert.alert(
          'Saved to ZeroPool',
          `Added ${res.added} file(s). Space saved: ${res.savings_pct.toFixed(1)}%`
        );
      } catch (e: unknown) {
        Alert.alert('Save Failed', e instanceof Error ? e.message : 'Unable to save folder');
      } finally {
        setScanning(false);
      }
    }, 200);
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
    } catch (e: unknown) {
      Alert.alert('Modify Error', e instanceof Error ? e.message : 'Unable to modify file');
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
      Alert.alert('Cleanup Complete', `Freed ${formatBytes(freed)} from pool.bin`);
    } finally {
      setScanning(false);
    }
  };

  const rawTotal = Math.max(1, stats?.raw_total_bytes ?? 0);
  const poolShare = (stats?.pool_bytes ?? 0) / rawTotal;
  const indexShare = (stats?.index_bytes ?? 0) / rawTotal;
  const savedShare = Math.max(0, 1 - poolShare - indexShare);
  const storedBytes = (stats?.pool_bytes ?? 0) + (stats?.index_bytes ?? 0);
  const savedBytes = Math.max(0, (stats?.raw_total_bytes ?? 0) - storedBytes);

  const quickFolders = [
    { label: 'Downloads', icon: 'file-download' as const, path: `${rootStorage}/Download` },
    { label: 'Documents', icon: 'description' as const, path: `${rootStorage}/Documents` },
    { label: 'Pictures', icon: 'photo-library' as const, path: `${rootStorage}/Pictures` },
    { label: 'DCIM', icon: 'camera-alt' as const, path: `${rootStorage}/DCIM` },
  ];

  return (
    <SafeAreaView style={styles.container}>
      <StatusBar style="dark" />

      {/* Google Drive Style Search Pill Header */}
      <View style={styles.headerContainer}>
        <View style={styles.searchBar}>
          <MaterialIcons name="search" size={22} color="#5f6368" style={{ marginRight: 10 }} />
          <TextInput
            style={styles.searchInput}
            value={query}
            onChangeText={setQuery}
            placeholder="Search in ZeroPool"
            placeholderTextColor="#5f6368"
          />
          <Image source={require('./assets/logo.png')} style={styles.avatarLogo} />
        </View>
      </View>

      {nativeNote ? (
        <View style={styles.errorBanner}>
          <MaterialIcons name="error-outline" size={18} color="#c5221f" />
          <Text style={styles.errorTxt}>{nativeNote}</Text>
        </View>
      ) : null}

      {tab === 'drive' ? (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          {/* Google Drive Storage Card */}
          <View style={styles.storageCard}>
            <View style={styles.storageHeader}>
              <MaterialIcons name="cloud-queue" size={22} color="#4285f4" />
              <Text style={styles.storageTitle}>ZeroPool Storage</Text>
              <Text style={styles.storageUsedText}>
                {formatBytes(storedBytes)} of {formatBytes(stats?.raw_total_bytes ?? 0)} used
              </Text>
            </View>

            <View style={styles.progressBarBackground}>
              <View style={[styles.progressSegment, { flex: Math.max(0.02, poolShare), backgroundColor: '#4285f4' }]} />
              <View style={[styles.progressSegment, { flex: Math.max(0.01, indexShare), backgroundColor: '#fbbc04' }]} />
              <View style={[styles.progressSegment, { flex: Math.max(0.02, savedShare), backgroundColor: '#34a853' }]} />
            </View>

            <View style={styles.storageFooter}>
              <Text style={styles.storageSubText}>
                {formatBytes(savedBytes)} saved ({stats ? `${stats.savings_pct.toFixed(1)}%` : '0.0%'}) • {stats?.file_count ?? 0} files
              </Text>
              {(stats?.reclaimable_bytes ?? 0) > 0 ? (
                <TouchableOpacity onPress={handleGc}>
                  <Text style={styles.cleanupLink}>Clean {formatBytes(stats?.reclaimable_bytes ?? 0)}</Text>
                </TouchableOpacity>
              ) : null}
            </View>
          </View>

          {/* Section Header + List/Grid Toggle */}
          <View style={styles.sectionHeader}>
            <Text style={styles.sectionTitle}>My Vault Files</Text>
            <TouchableOpacity onPress={() => setIsGridView(!isGridView)} style={styles.toggleButton}>
              <MaterialIcons name={isGridView ? 'view-list' : 'grid-view'} size={22} color="#5f6368" />
            </TouchableOpacity>
          </View>

          {filteredFiles.length === 0 ? (
            <View style={styles.emptyBox}>
              <MaterialIcons name="folder-open" size={48} color="#dadce0" />
              <Text style={styles.emptyTitle}>No files in ZeroPool yet</Text>
              <Text style={styles.emptySub}>Tap the + button below to pick a folder and save space.</Text>
            </View>
          ) : isGridView ? (
            <FlatList
              data={filteredFiles}
              key="GRID"
              numColumns={2}
              keyExtractor={(item) => item.name}
              scrollEnabled={false}
              columnWrapperStyle={styles.gridRow}
              renderItem={({ item }) => {
                const ic = getDriveIcon(item.name);
                return (
                  <TouchableOpacity style={styles.gridItemCard} onPress={() => handleOpenFile(item.name)}>
                    <View style={styles.gridIconContainer}>
                      <MaterialIcons name={ic.icon} size={38} color={ic.color} />
                    </View>
                    <Text style={styles.gridItemName} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <View style={styles.gridItemFooter}>
                      <Text style={styles.gridItemSubText}>{formatBytes(item.original_size)}</Text>
                      <TouchableOpacity onPress={() => setSelectedFile(item)}>
                        <MaterialIcons name="more-vert" size={18} color="#5f6368" />
                      </TouchableOpacity>
                    </View>
                  </TouchableOpacity>
                );
              }}
            />
          ) : (
            <FlatList
              data={filteredFiles}
              key="LIST"
              keyExtractor={(item) => item.name}
              scrollEnabled={false}
              renderItem={({ item }) => {
                const ic = getDriveIcon(item.name);
                return (
                  <TouchableOpacity style={styles.listItemRow} onPress={() => handleOpenFile(item.name)}>
                    <View style={styles.listIconBox}>
                      <MaterialIcons name={ic.icon} size={22} color={ic.color} />
                    </View>
                    <View style={styles.listTextContainer}>
                      <Text style={styles.listTitle} numberOfLines={1}>
                        {item.name}
                      </Text>
                      <Text style={styles.listSubtitle}>
                        {formatBytes(item.original_size)} • {WRAP_LABELS[item.wrap_mode] ?? 'RAW'}
                      </Text>
                    </View>
                    <TouchableOpacity onPress={() => setSelectedFile(item)} style={styles.listMoreButton}>
                      <MaterialIcons name="more-vert" size={20} color="#5f6368" />
                    </TouchableOpacity>
                  </TouchableOpacity>
                );
              }}
            />
          )}
        </ScrollView>
      ) : tab === 'browse' ? (
        <View style={{ flex: 1 }}>
          {!hasStoragePerm ? (
            <View style={styles.permCard}>
              <Text style={styles.permTitle}>Storage access needed</Text>
              <Text style={styles.permSub}>Grant file access so you can pick folders directly.</Text>
              <TouchableOpacity
                style={styles.permBtn}
                onPress={async () => {
                  await client.requestStoragePermission();
                  setTimeout(() => loadFolder(''), 1200);
                }}
              >
                <Text style={styles.permBtnTxt}>Grant Permission</Text>
              </TouchableOpacity>
            </View>
          ) : null}

          <View>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.quickRow}>
              {quickFolders.map((qf) => (
                <TouchableOpacity key={qf.label} style={styles.quickChip} onPress={() => loadFolder(qf.path)}>
                  <MaterialIcons name={qf.icon} size={16} color="#1967d2" />
                  <Text style={styles.quickChipTxt}>{qf.label}</Text>
                </TouchableOpacity>
              ))}
            </ScrollView>
          </View>

          <View style={styles.pathBar}>
            {listing?.parent ? (
              <TouchableOpacity onPress={() => loadFolder(listing.parent)} style={styles.upBtn}>
                <MaterialIcons name="arrow-back" size={20} color="#3c4043" />
              </TouchableOpacity>
            ) : null}
            <Text style={styles.pathTxt} numberOfLines={1}>
              {listing?.current || rootStorage}
            </Text>
            <TouchableOpacity
              style={styles.scanBtn}
              onPress={() => handleScanFolder(listing?.current || rootStorage)}
            >
              <MaterialIcons name="analytics" size={16} color="#ffffff" />
              <Text style={styles.scanBtnTxt}>Scan</Text>
            </TouchableOpacity>
          </View>

          <FlatList
            data={listing?.folders ?? []}
            keyExtractor={(item) => item.path}
            contentContainerStyle={{ paddingBottom: 90 }}
            ListEmptyComponent={
              <Text style={styles.emptySub}>No subfolders here. Tap "Scan" to check savings.</Text>
            }
            renderItem={({ item }) => (
              <TouchableOpacity style={styles.listItemRow} onPress={() => loadFolder(item.path)}>
                <View style={styles.listIconBox}>
                  <MaterialIcons name="folder" size={22} color="#5f6368" />
                </View>
                <View style={styles.listTextContainer}>
                  <Text style={styles.listTitle} numberOfLines={1}>
                    {item.name}
                  </Text>
                </View>
                <MaterialIcons name="chevron-right" size={22} color="#5f6368" />
              </TouchableOpacity>
            )}
          />
        </View>
      ) : (
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={styles.storageCard}>
            <Text style={styles.settingsHeading}>ZeroPool Unified Engine</Text>
            <Text style={styles.storageSubText}>
              Automatically combines A∪B Union-Pool deduplication, format unwrapping (PDF, DOCX, PNG,
              PE/ELF BCJ), and adaptive LZMA2 in one unified pass.
            </Text>
          </View>

          <View style={styles.storageCard}>
            <Text style={styles.settingsHeading}>Device Diagnostics</Text>
            <Text style={styles.diagLine}>App: ZeroPool 0.4.0</Text>
            <Text style={styles.diagLine}>
              Native Rust Core: {nativeNote ? `Error (${nativeNote})` : 'Loaded (arm64 / armv7)'}
            </Text>
            <Text style={styles.diagLine}>Storage Access: {hasStoragePerm ? 'Granted' : 'Not Granted'}</Text>
            {!hasStoragePerm ? (
              <TouchableOpacity
                style={[styles.permBtn, { marginTop: 12 }]}
                onPress={() => client.requestStoragePermission()}
              >
                <Text style={styles.permBtnTxt}>Grant Permission</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        </ScrollView>
      )}

      {/* Google Drive Squircle FAB on Drive tab */}
      {tab === 'drive' ? (
        <TouchableOpacity style={styles.fab} onPress={() => setTab('browse')}>
          <MaterialIcons name="add" size={30} color="#1967d2" />
        </TouchableOpacity>
      ) : null}

      {/* Google Material Bottom Navigation */}
      <View style={styles.bottomBar}>
        <TouchableOpacity style={styles.navItem} onPress={() => setTab('drive')}>
          <View style={[styles.navPill, tab === 'drive' && styles.navPillActive]}>
            <MaterialIcons name="folder" size={20} color={tab === 'drive' ? '#1967d2' : '#5f6368'} />
          </View>
          <Text style={[styles.navTxt, tab === 'drive' && styles.navTxtActive]}>Files</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.navItem}
          onPress={() => {
            setTab('browse');
            loadFolder(listing?.current || '');
          }}
        >
          <View style={[styles.navPill, tab === 'browse' && styles.navPillActive]}>
            <MaterialIcons name="create-new-folder" size={20} color={tab === 'browse' ? '#1967d2' : '#5f6368'} />
          </View>
          <Text style={[styles.navTxt, tab === 'browse' && styles.navTxtActive]}>Browse</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.navItem} onPress={() => setTab('settings')}>
          <View style={[styles.navPill, tab === 'settings' && styles.navPillActive]}>
            <MaterialIcons name="settings" size={20} color={tab === 'settings' ? '#1967d2' : '#5f6368'} />
          </View>
          <Text style={[styles.navTxt, tab === 'settings' && styles.navTxtActive]}>Settings</Text>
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

      <Modal visible={selectedFile !== null} animationType="fade" transparent onRequestClose={() => setSelectedFile(null)}>
        <TouchableOpacity style={styles.sheetBack} activeOpacity={1} onPress={() => setSelectedFile(null)}>
          <View style={styles.actionSheet}>
            <Text style={styles.sheetTitle} numberOfLines={1}>
              {selectedFile?.name}
            </Text>
            <TouchableOpacity style={styles.sheetItem} onPress={() => selectedFile && handleOpenFile(selectedFile.name)}>
              <MaterialIcons name="visibility" size={20} color="#3c4043" />
              <Text style={styles.sheetItemTxt}>Read / Edit</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.sheetItem} onPress={() => selectedFile && handleDelete(selectedFile.name)}>
              <MaterialIcons name="delete-outline" size={20} color="#ea4335" />
              <Text style={[styles.sheetItemTxt, { color: '#ea4335' }]}>Delete from ZeroPool</Text>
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
                <Text style={styles.saveTxt}>Save</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#ffffff' },
  scrollContent: { paddingBottom: 140 },
  headerContainer: { paddingHorizontal: 16, paddingVertical: 10 },
  searchBar: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#f1f3f4',
    borderRadius: 28,
    height: 48,
    paddingHorizontal: 16,
  },
  searchInput: { flex: 1, color: '#202124', fontSize: 15 },
  avatarLogo: { width: 30, height: 30, borderRadius: 15, marginLeft: 8 },
  errorBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginBottom: 8,
    backgroundColor: '#fce8e6',
    borderRadius: 10,
    padding: 10,
  },
  errorTxt: { color: '#c5221f', fontSize: 12, flex: 1 },
  storageCard: {
    backgroundColor: '#f8f9fa',
    marginHorizontal: 16,
    marginTop: 6,
    borderRadius: 12,
    padding: 16,
    borderWidth: 1,
    borderColor: '#e8eaed',
  },
  storageHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 10 },
  storageTitle: { fontSize: 15, fontWeight: '600', color: '#3c4043', marginLeft: 8, flex: 1 },
  storageUsedText: { fontSize: 12, color: '#5f6368' },
  progressBarBackground: {
    height: 6,
    backgroundColor: '#e8eaed',
    borderRadius: 3,
    flexDirection: 'row',
    overflow: 'hidden',
    marginBottom: 8,
  },
  progressSegment: { height: '100%' },
  storageFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  storageSubText: { fontSize: 12, color: '#5f6368' },
  cleanupLink: { fontSize: 12, color: '#1967d2', fontWeight: '600' },
  sectionHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    marginTop: 18,
    marginBottom: 8,
  },
  sectionTitle: { fontSize: 14, fontWeight: '600', color: '#3c4043' },
  toggleButton: { padding: 4 },
  listItemRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 16 },
  listIconBox: {
    width: 40,
    height: 40,
    borderRadius: 8,
    backgroundColor: '#f1f3f4',
    justifyContent: 'center',
    alignItems: 'center',
    marginRight: 14,
  },
  listTextContainer: { flex: 1 },
  listTitle: { fontSize: 14, color: '#202124', fontWeight: '500' },
  listSubtitle: { fontSize: 12, color: '#5f6368', marginTop: 2 },
  listMoreButton: { padding: 4 },
  gridRow: { justifyContent: 'space-between', paddingHorizontal: 16 },
  gridItemCard: {
    width: (screenWidth - 44) / 2,
    backgroundColor: '#f8f9fa',
    borderRadius: 12,
    padding: 12,
    marginBottom: 12,
    borderWidth: 1,
    borderColor: '#e8eaed',
  },
  gridIconContainer: { height: 56, justifyContent: 'center', alignItems: 'center', marginBottom: 8 },
  gridItemName: { fontSize: 14, color: '#202124', fontWeight: '500', marginBottom: 4 },
  gridItemFooter: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginTop: 4 },
  gridItemSubText: { fontSize: 11, color: '#5f6368' },
  emptyBox: { alignItems: 'center', paddingVertical: 48, paddingHorizontal: 24 },
  emptyTitle: { fontSize: 16, fontWeight: '600', color: '#3c4043', marginTop: 12 },
  emptySub: { fontSize: 13, color: '#5f6368', textAlign: 'center', marginTop: 6 },
  fab: {
    position: 'absolute',
    bottom: 80,
    right: 20,
    backgroundColor: '#ffffff',
    width: 56,
    height: 56,
    borderRadius: 16,
    justifyContent: 'center',
    alignItems: 'center',
    elevation: 6,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 3 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
  },
  permCard: {
    backgroundColor: '#fef7e0',
    marginHorizontal: 16,
    marginBottom: 10,
    borderRadius: 12,
    padding: 14,
  },
  permTitle: { color: '#b06000', fontWeight: '600', fontSize: 14 },
  permSub: { color: '#5f6368', fontSize: 12, marginTop: 2, marginBottom: 10 },
  permBtn: { backgroundColor: '#1a73e8', borderRadius: 8, paddingVertical: 9, alignItems: 'center' },
  permBtnTxt: { color: '#ffffff', fontWeight: '600', fontSize: 13 },
  quickRow: { paddingHorizontal: 16, paddingBottom: 10, gap: 8 },
  quickChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    backgroundColor: '#e8f0fe',
    paddingHorizontal: 14,
    paddingVertical: 8,
    borderRadius: 18,
  },
  quickChipTxt: { color: '#1967d2', fontWeight: '600', fontSize: 12 },
  pathBar: {
    flexDirection: 'row',
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 8,
    backgroundColor: '#f1f3f4',
    borderRadius: 12,
    padding: 8,
    gap: 8,
  },
  upBtn: { padding: 4 },
  pathTxt: { flex: 1, color: '#3c4043', fontSize: 12 },
  scanBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#1a73e8',
    paddingHorizontal: 12,
    paddingVertical: 7,
    borderRadius: 8,
  },
  scanBtnTxt: { color: '#ffffff', fontWeight: '600', fontSize: 12 },
  bottomBar: {
    position: 'absolute',
    bottom: 0,
    left: 0,
    right: 0,
    flexDirection: 'row',
    backgroundColor: '#f8f9fa',
    borderTopWidth: 1,
    borderTopColor: '#e8eaed',
    paddingVertical: 8,
  },
  navItem: { flex: 1, alignItems: 'center' },
  navPill: { paddingHorizontal: 18, paddingVertical: 4, borderRadius: 16, marginBottom: 2 },
  navPillActive: { backgroundColor: '#d2e3fc' },
  navTxt: { fontSize: 11, color: '#5f6368', fontWeight: '500' },
  navTxtActive: { color: '#1967d2', fontWeight: '600' },
  sheetBack: { flex: 1, backgroundColor: 'rgba(32, 33, 36, 0.45)', justifyContent: 'flex-end' },
  actionSheet: { backgroundColor: '#ffffff', borderTopLeftRadius: 20, borderTopRightRadius: 20, padding: 20 },
  sheetTitle: { color: '#202124', fontSize: 15, fontWeight: '600', marginBottom: 12 },
  sheetItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 14,
    borderTopWidth: 1,
    borderTopColor: '#f1f3f4',
  },
  sheetItemTxt: { color: '#3c4043', fontSize: 15, fontWeight: '500' },
  modalBack: { flex: 1, backgroundColor: 'rgba(32, 33, 36, 0.5)', justifyContent: 'center', padding: 18 },
  modalCard: { backgroundColor: '#ffffff', borderRadius: 16, padding: 18 },
  modalTitle: { color: '#202124', fontSize: 16, fontWeight: '600' },
  modalSub: { color: '#1a73e8', fontSize: 12, marginBottom: 10 },
  editor: {
    backgroundColor: '#f8f9fa',
    color: '#202124',
    borderRadius: 10,
    padding: 12,
    height: 180,
    textAlignVertical: 'top',
    fontSize: 13,
    borderWidth: 1,
    borderColor: '#e8eaed',
    marginBottom: 12,
  },
  modalActions: { flexDirection: 'row', justifyContent: 'flex-end', gap: 10 },
  cancelBtn: { paddingHorizontal: 14, paddingVertical: 10 },
  cancelTxt: { color: '#5f6368', fontWeight: '600' },
  saveBtn: { backgroundColor: '#1a73e8', paddingHorizontal: 16, paddingVertical: 10, borderRadius: 10 },
  saveTxt: { color: '#ffffff', fontWeight: '600' },
  settingsHeading: { fontSize: 15, fontWeight: '600', color: '#202124', marginBottom: 4 },
  settingOpt: {
    borderWidth: 1,
    borderColor: '#e8eaed',
    borderRadius: 10,
    padding: 12,
    marginTop: 8,
    backgroundColor: '#ffffff',
  },
  settingOptActive: { borderColor: '#1a73e8', backgroundColor: '#e8f0fe' },
  settingTitle: { color: '#202124', fontSize: 14, fontWeight: '600', marginBottom: 2 },
  settingDesc: { color: '#5f6368', fontSize: 12, lineHeight: 17 },
  diagLine: { color: '#5f6368', fontSize: 13, marginTop: 6 },
});
