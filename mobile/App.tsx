import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  Image,
  Modal,
  RefreshControl,
  SafeAreaView,
  ScrollView,
  StatusBar,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  DriveClient,
  DriveFileItem,
  DriveStats,
  formatBytes,
  NativeStatus,
  OptimizeResult,
  ScannedFileEntry,
  WRAP_LABELS,
} from './src/api';
import { QueueProgress, ScanningOverlay } from './src/components/ScanningOverlay';
import { StrategySearchModal } from './src/components/StrategySearchModal';
import {
  AppIcon,
  Badge,
  Card,
  EmptyState,
  IconName,
  LoadingView,
  MetricCard,
  PrimaryButton,
  ScreenHeader,
  ZP_COLORS,
} from './src/components/UI';

const LOGO_SRC = require('./assets/logo.png');

type TabKey = 'files' | 'browse' | 'settings';
type WrapFilter = 'all' | 'pdf' | 'zip' | 'png' | 'bcj' | 'raw';

const WRAP_FILTERS: Array<{ key: WrapFilter; label: string; mode: number | null }> = [
  { key: 'all', label: 'All', mode: null },
  { key: 'pdf', label: 'PDF', mode: 1 },
  { key: 'zip', label: 'ZIP/DOCX', mode: 2 },
  { key: 'png', label: 'PNG', mode: 3 },
  { key: 'bcj', label: 'EXE/BCJ', mode: 4 },
  { key: 'raw', label: 'RAW', mode: 0 },
];

function getFileVisual(wrapMode: number): {
  icon: IconName;
  color: string;
  tone: 'blue' | 'green' | 'amber' | 'red' | 'neutral';
} {
  switch (wrapMode) {
    case 1:
      return { icon: 'document-text-outline', color: ZP_COLORS.redAccent, tone: 'red' };
    case 2:
      return { icon: 'archive-outline', color: ZP_COLORS.blue, tone: 'blue' };
    case 3:
      return { icon: 'image-outline', color: ZP_COLORS.greenAccent, tone: 'green' };
    case 4:
      return { icon: 'terminal-outline', color: ZP_COLORS.amberAccent, tone: 'amber' };
    default:
      return { icon: 'document-outline', color: ZP_COLORS.inkSecondary, tone: 'neutral' };
  }
}

export default function App() {
  const [client] = useState(() => new DriveClient());
  const [activeTab, setActiveTab] = useState<TabKey>('files');
  const [booting, setBooting] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [nativeStatus, setNativeStatus] = useState<NativeStatus | null>(null);
  const [stats, setStats] = useState<DriveStats | null>(null);
  const [files, setFiles] = useState<DriveFileItem[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [wrapFilter, setWrapFilter] = useState<WrapFilter>('all');

  // Folder browser state
  const [currentDir, setCurrentDir] = useState('');
  const [parentDir, setParentDir] = useState('');
  const [folders, setFolders] = useState<Array<{ name: string; path: string }>>([]);

  // Scanning & modals
  const [scanning, setScanning] = useState(false);
  const [scanTitle, setScanTitle] = useState('Analyzing Files');
  const [queueProgress, setQueueProgress] = useState<QueueProgress | null>(null);
  const cancelQueueRef = useRef(false);
  const [optModalOpen, setOptModalOpen] = useState(false);
  const [optResult, setOptResult] = useState<OptimizeResult | null>(null);
  const [selectedFile, setSelectedFile] = useState<{
    name: string;
    size: number;
    preview: string;
  } | null>(null);
  const [editText, setEditText] = useState('');

  const loadDirectory = useCallback(
    async (dirPath: string) => {
      try {
        const res = await client.listDirectory(dirPath);
        setCurrentDir(res.current);
        setParentDir(res.parent);
        setFolders(res.folders);
      } catch (err: any) {
        Alert.alert('Directory Error', err?.message || String(err));
      }
    },
    [client]
  );

  const refreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      const [status, s, f] = await Promise.all([
        client.getNativeStatus(),
        client.getStats(),
        client.listFiles(),
      ]);
      setNativeStatus(status);
      setStats(s);
      setFiles(f);
      if (status?.hasStoragePermission && !currentDir) {
        await loadDirectory(status.rootStorage || '');
      }
    } catch (err: any) {
      Alert.alert('Vault Error', err?.message || String(err));
    } finally {
      setRefreshing(false);
      setBooting(false);
    }
  }, [client, currentDir, loadDirectory]);

  useEffect(() => {
    refreshAll();
  }, [refreshAll]);

  const handleRequestPermission = async () => {
    const granted = await client.requestStoragePermission();
    const status = await client.getNativeStatus();
    setNativeStatus(status);
    if (granted) {
      await loadDirectory(status?.rootStorage || '');
      setActiveTab('browse');
    } else {
      Alert.alert(
        'Permission Required',
        'Please allow "All files access" for ZeroPool in Android Settings so it can scan folders.'
      );
    }
  };

  const handleScanFolder = async (folder: string) => {
    if (!folder) return;
    setQueueProgress(null);
    setScanTitle('Scanning Folder');
    setScanning(true);
    try {
      const res = await client.optimizeFolder(folder);
      setOptResult(res);
      setOptModalOpen(true);
    } catch (err: any) {
      Alert.alert('Scan Error', err?.message || String(err));
    } finally {
      setScanning(false);
    }
  };

  const handleSaveSelected = async (selectedFiles: ScannedFileEntry[]) => {
    if (selectedFiles.length === 0) return;
    setOptModalOpen(false);
    cancelQueueRef.current = false;

    // Group into <= 10 MB batches for smooth progress updates and low mobile RAM usage
    const BATCH_LIMIT = 10 * 1024 * 1024;
    const batches: ScannedFileEntry[][] = [];
    let currentBatch: ScannedFileEntry[] = [];
    let currentBytes = 0;

    for (const f of selectedFiles) {
      if (currentBatch.length > 0 && currentBytes + f.size > BATCH_LIMIT) {
        batches.push(currentBatch);
        currentBatch = [];
        currentBytes = 0;
      }
      currentBatch.push(f);
      currentBytes += f.size;
    }
    if (currentBatch.length > 0) batches.push(currentBatch);

    const totalBytes = selectedFiles.reduce((acc, f) => acc + f.size, 0);
    const startMs = Date.now();
    let processedBytes = 0;
    let totalAdded = 0;
    let latestSavings = 0;
    let lastEta: number | null = null;

    setScanTitle('Saving to ZeroPool');
    setQueueProgress({
      currentBatch: 1,
      totalBatches: batches.length,
      processedBytes: 0,
      totalBytes,
      elapsedSec: 0,
      etaSec: null,
    });
    setScanning(true);

    const timer = setInterval(() => {
      const elapsedSec = (Date.now() - startMs) / 1000;
      setQueueProgress((prev) => {
        if (!prev) return null;
        if (lastEta !== null && lastEta > 1) {
          lastEta = Math.max(0, lastEta - 1);
        }
        return { ...prev, elapsedSec, etaSec: lastEta };
      });
    }, 1000);

    try {
      for (let i = 0; i < batches.length; i++) {
        if (cancelQueueRef.current) break;
        const batch = batches[i];
        const batchBytes = batch.reduce((acc, f) => acc + f.size, 0);

        setQueueProgress({
          currentBatch: i + 1,
          totalBatches: batches.length,
          processedBytes,
          totalBytes,
          elapsedSec: (Date.now() - startMs) / 1000,
          etaSec: lastEta,
        });

        const res = await client.addFileBatch(
          currentDir,
          batch.map((b) => b.name),
          true
        );
        totalAdded += res.added;
        latestSavings = res.savings_pct;
        processedBytes += batchBytes;

        const elapsedSec = Math.max(0.2, (Date.now() - startMs) / 1000);
        const rate = processedBytes / elapsedSec;
        const rawEta = rate > 0 ? Math.max(0, (totalBytes - processedBytes) / rate) : null;
        if (rawEta !== null) {
          lastEta = lastEta === null ? rawEta : Math.min(lastEta, rawEta);
        }
      }

      await refreshAll();
      setActiveTab('files');
      Alert.alert(
        cancelQueueRef.current ? 'Stopped Queue' : 'Saved to ZeroPool',
        `Added ${totalAdded} files (${latestSavings.toFixed(1)}% total space saved).`
      );
    } catch (err: any) {
      Alert.alert('Save Failed', err?.message || String(err));
    } finally {
      clearInterval(timer);
      setScanning(false);
      setQueueProgress(null);
    }
  };

  const handleOpenFile = async (name: string) => {
    try {
      const res = await client.readFile(name);
      setSelectedFile(res);
      setEditText(res.preview);
    } catch (err: any) {
      Alert.alert('Read Error', err?.message || String(err));
    }
  };

  const handleSaveEdit = async () => {
    if (!selectedFile) return;
    try {
      await client.modifyTextFile(selectedFile.name, editText);
      setSelectedFile(null);
      await refreshAll();
      Alert.alert('Updated', 'File delta updated in ZeroPool.');
    } catch (err: any) {
      Alert.alert('Update Error', err?.message || String(err));
    }
  };

  const handleDeleteFile = (name: string) => {
    Alert.alert('Delete from ZeroPool?', `Remove "${name}" from the local vault?`, [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await client.deleteFile(name);
            await refreshAll();
          } catch (err: any) {
            Alert.alert('Delete Failed', err?.message || String(err));
          }
        },
      },
    ]);
  };

  const handleGc = async () => {
    try {
      const reclaimed = await client.runGc();
      await refreshAll();
      Alert.alert('Garbage Collection', `Reclaimed ${formatBytes(reclaimed)} from pool.`);
    } catch (err: any) {
      Alert.alert('GC Failed', err?.message || String(err));
    }
  };

  const filteredFiles = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const targetMode = WRAP_FILTERS.find((f) => f.key === wrapFilter)?.mode ?? null;
    return files.filter((item) => {
      if (targetMode !== null && item.wrap_mode !== targetMode) return false;
      if (q && !item.name.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [files, searchQuery, wrapFilter]);

  if (booting) {
    return (
      <SafeAreaView style={styles.root}>
        <StatusBar barStyle="dark-content" backgroundColor={ZP_COLORS.white} />
        <LoadingView message="Loading your vault…" />
      </SafeAreaView>
    );
  }

  const rawBytes = Math.max(stats?.raw_total_bytes ?? 0, 1);
  const livePct = Math.min(100, ((stats?.live_bytes ?? 0) / rawBytes) * 100);
  const indexPct = Math.min(100, ((stats?.index_bytes ?? 0) / rawBytes) * 100);
  const reclaimPct = Math.min(100, ((stats?.reclaimable_bytes ?? 0) / rawBytes) * 100);
  const savedPct = Math.max(0, 100 - livePct - indexPct - reclaimPct);

  const headerSubtitle =
    activeTab === 'files'
      ? `${stats?.file_count ?? 0} files • ${(stats?.savings_pct ?? 0).toFixed(1)}% saved`
      : activeTab === 'browse'
      ? currentDir || 'Select a device folder to scan'
      : 'Storage & Vault Settings';

  const quickPaths = nativeStatus?.rootStorage
    ? [
        { label: 'Download', path: `${nativeStatus.rootStorage}/Download` },
        { label: 'Documents', path: `${nativeStatus.rootStorage}/Documents` },
        { label: 'Pictures', path: `${nativeStatus.rootStorage}/Pictures` },
      ]
    : [];

  return (
    <SafeAreaView style={styles.root}>
      <StatusBar barStyle="dark-content" backgroundColor={ZP_COLORS.white} />

      <ScreenHeader
        title="ZeroPool"
        subtitle={headerSubtitle}
      />

      {activeTab === 'files' && (
        <ScrollView
          style={styles.scroll}
          contentContainerStyle={styles.scrollContent}
          refreshControl={
            <RefreshControl
              refreshing={refreshing}
              onRefresh={refreshAll}
              tintColor={ZP_COLORS.blue}
            />
          }
        >
          {!nativeStatus?.hasStoragePermission ? (
            <Card style={styles.permCard}>
              <View style={styles.permRow}>
                <View style={styles.permIconWrap}>
                  <AppIcon name="shield-checkmark-outline" size={22} color={ZP_COLORS.amber} />
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={styles.permTitle}>Storage Permission Needed</Text>
                  <Text style={styles.permSub}>
                    Allow file access so ZeroPool can scan and deduplicate your device folders offline.
                  </Text>
                </View>
              </View>
              <PrimaryButton
                label="Grant Storage Access"
                icon="folder-open-outline"
                onPress={handleRequestPermission}
                style={{ marginTop: 12 }}
              />
            </Card>
          ) : null}

          {/* 2-Column Metric Grid */}
          <View style={styles.metricGrid}>
            <MetricCard
              label="Space Saved"
              value={`${(stats?.savings_pct ?? 0).toFixed(1)}%`}
              meta={`${formatBytes(stats?.raw_total_bytes ?? 0)} → ${formatBytes(stats?.pool_bytes ?? 0)}`}
              icon="trending-down-outline"
              accentColor={ZP_COLORS.greenAccent}
            />
            <MetricCard
              label="Vault Files"
              value={`${stats?.file_count ?? 0}`}
              meta={
                (stats?.reclaimable_bytes ?? 0) > 0
                  ? `${formatBytes(stats?.reclaimable_bytes ?? 0)} GC ready`
                  : `${formatBytes(stats?.index_bytes ?? 0)} index`
              }
              icon="layers-outline"
              accentColor={ZP_COLORS.blue}
            />
          </View>

          {/* Segmented Storage Breakdown */}
          <Card>
            <View style={styles.cardTopRow}>
              <Text style={styles.sectionTitle}>Storage Breakdown</Text>
              <Text style={styles.sectionSubRight}>
                {formatBytes(stats?.pool_bytes ?? 0)} used
              </Text>
            </View>

            <View style={styles.barTrack}>
              <View style={[styles.barSeg, { width: `${livePct}%`, backgroundColor: ZP_COLORS.blue }]} />
              <View style={[styles.barSeg, { width: `${indexPct}%`, backgroundColor: ZP_COLORS.amberAccent }]} />
              <View style={[styles.barSeg, { width: `${reclaimPct}%`, backgroundColor: ZP_COLORS.redAccent }]} />
              <View style={[styles.barSeg, { width: `${savedPct}%`, backgroundColor: ZP_COLORS.greenAccent }]} />
            </View>

            <View style={styles.legendGrid}>
              <View style={styles.legendItem}>
                <View style={[styles.dot, { backgroundColor: ZP_COLORS.blue }]} />
                <Text style={styles.legendTxt}>Live {formatBytes(stats?.live_bytes ?? 0)}</Text>
              </View>
              <View style={styles.legendItem}>
                <View style={[styles.dot, { backgroundColor: ZP_COLORS.amberAccent }]} />
                <Text style={styles.legendTxt}>Index {formatBytes(stats?.index_bytes ?? 0)}</Text>
              </View>
              <View style={styles.legendItem}>
                <View style={[styles.dot, { backgroundColor: ZP_COLORS.greenAccent }]} />
                <Text style={styles.legendTxt}>
                  Saved {formatBytes(Math.max(0, (stats?.raw_total_bytes ?? 0) - (stats?.pool_bytes ?? 0)))}
                </Text>
              </View>
            </View>

            <View style={styles.actionRow}>
              <PrimaryButton
                label="Scan Folder"
                icon="scan-outline"
                onPress={() => setActiveTab('browse')}
                style={{ flex: 1 }}
              />
              {(stats?.reclaimable_bytes ?? 0) > 0 ? (
                <PrimaryButton
                  label="Run GC"
                  icon="sparkles-outline"
                  variant="secondary"
                  onPress={handleGc}
                  style={{ flex: 1 }}
                />
              ) : null}
            </View>
          </Card>

          {/* Search & Scope Filter Bar */}
          <Card style={{ padding: 12 }}>
            <View style={styles.searchBox}>
              <AppIcon name="search-outline" size={18} color={ZP_COLORS.inkSecondary} />
              <TextInput
                style={styles.searchInput}
                value={searchQuery}
                onChangeText={setSearchQuery}
                placeholder="Search vault files…"
                placeholderTextColor={ZP_COLORS.inkMuted}
              />
              {searchQuery ? (
                <TouchableOpacity onPress={() => setSearchQuery('')}>
                  <AppIcon name="close-circle" size={18} color={ZP_COLORS.inkMuted} />
                </TouchableOpacity>
              ) : null}
            </View>

            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chipRow}
            >
              {WRAP_FILTERS.map((f) => {
                const active = wrapFilter === f.key;
                return (
                  <TouchableOpacity
                    key={f.key}
                    onPress={() => setWrapFilter(f.key)}
                    style={[styles.filterChip, active && styles.filterChipActive]}
                    activeOpacity={0.8}
                  >
                    <Text style={[styles.filterChipTxt, active && styles.filterChipTxtActive]}>
                      {f.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </Card>

          {/* Vault File List */}
          <View style={styles.listHeader}>
            <Text style={styles.sectionTitle}>Stored Files ({filteredFiles.length})</Text>
          </View>

          {filteredFiles.length === 0 ? (
            <EmptyState
              icon="folder-open-outline"
              title={files.length === 0 ? 'Vault is Empty' : 'No Matching Files'}
              message={
                files.length === 0
                  ? 'Pick any folder in Browse to scan, unwrap streams, and store deduplicated files.'
                  : 'Try clearing your search query or switching the format filter.'
              }
              actionLabel={files.length === 0 ? 'Browse Folders' : undefined}
              onAction={files.length === 0 ? () => setActiveTab('browse') : undefined}
            />
          ) : (
            filteredFiles.map((item) => {
              const vis = getFileVisual(item.wrap_mode);
              return (
                <Card key={item.name} style={styles.fileCard}>
                  <TouchableOpacity
                    style={styles.fileMain}
                    onPress={() => handleOpenFile(item.name)}
                    activeOpacity={0.75}
                  >
                    <View
                      style={[
                        styles.fileIconWrap,
                        {
                          backgroundColor: `${vis.color}16`,
                          borderColor: `${vis.color}36`,
                        },
                      ]}
                    >
                      <AppIcon name={vis.icon} size={20} color={vis.color} />
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.fileName} numberOfLines={1}>
                        {item.name}
                      </Text>
                      <View style={styles.fileMetaRow}>
                        <Text style={styles.fileMeta}>
                          {formatBytes(item.original_size)} • {item.segment_count} seg
                        </Text>
                        <Badge label={WRAP_LABELS[item.wrap_mode] || 'RAW'} tone={vis.tone} />
                      </View>
                    </View>
                  </TouchableOpacity>

                  <View style={styles.fileActions}>
                    <TouchableOpacity
                      style={styles.iconActionBtn}
                      onPress={() => handleOpenFile(item.name)}
                    >
                      <AppIcon name="eye-outline" size={18} color={ZP_COLORS.blueDark} />
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={styles.iconActionBtn}
                      onPress={() => handleDeleteFile(item.name)}
                    >
                      <AppIcon name="trash-outline" size={18} color={ZP_COLORS.red} />
                    </TouchableOpacity>
                  </View>
                </Card>
              );
            })
          )}
        </ScrollView>
      )}

      {activeTab === 'browse' && (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          <Card>
            <View style={styles.cardTopRow}>
              <Text style={styles.sectionTitle}>Current Directory</Text>
              {parentDir ? (
                <TouchableOpacity
                  style={styles.upPill}
                  onPress={() => loadDirectory(parentDir)}
                  activeOpacity={0.8}
                >
                  <AppIcon name="arrow-up-outline" size={15} color={ZP_COLORS.blueDark} />
                  <Text style={styles.upPillTxt}>Parent</Text>
                </TouchableOpacity>
              ) : null}
            </View>
            <Text style={styles.pathText} numberOfLines={2}>
              {currentDir || 'Storage access required'}
            </Text>

            {quickPaths.length > 0 ? (
              <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                contentContainerStyle={[styles.chipRow, { marginTop: 10 }]}
              >
                {quickPaths.map((qp) => (
                  <TouchableOpacity
                    key={qp.label}
                    style={styles.quickChip}
                    onPress={() => loadDirectory(qp.path)}
                    activeOpacity={0.8}
                  >
                    <AppIcon name="folder-outline" size={14} color={ZP_COLORS.blueDark} />
                    <Text style={styles.quickChipTxt}>{qp.label}</Text>
                  </TouchableOpacity>
                ))}
              </ScrollView>
            ) : null}

            <PrimaryButton
              label="Scan & Save This Folder"
              icon="scan-outline"
              onPress={() => handleScanFolder(currentDir)}
              disabled={!currentDir}
              style={{ marginTop: 12 }}
            />
          </Card>

          <View style={styles.listHeader}>
            <Text style={styles.sectionTitle}>Subfolders ({folders.length})</Text>
          </View>

          {folders.length === 0 ? (
            <EmptyState
              icon="folder-outline"
              title="No Subfolders"
              message="Tap 'Scan & Save This Folder' above to analyze and deduplicate the files inside this directory."
            />
          ) : (
            folders.map((folder) => (
              <Card key={folder.path} style={styles.folderCard}>
                <TouchableOpacity
                  style={styles.folderRow}
                  onPress={() => loadDirectory(folder.path)}
                  activeOpacity={0.75}
                >
                  <View style={styles.folderIconWrap}>
                    <AppIcon name="folder" size={20} color={ZP_COLORS.blue} />
                  </View>
                  <Text style={styles.folderName} numberOfLines={1}>
                    {folder.name}
                  </Text>
                  <AppIcon name="chevron-forward" size={18} color={ZP_COLORS.inkMuted} />
                </TouchableOpacity>
              </Card>
            ))
          )}
        </ScrollView>
      )}

      {activeTab === 'settings' && (
        <ScrollView style={styles.scroll} contentContainerStyle={styles.scrollContent}>
          <Card style={styles.brandCard}>
            <View style={styles.brandLogoFrame}>
              <Image source={LOGO_SRC} style={styles.brandLogo} resizeMode="contain" />
            </View>
            <View style={{ flex: 1 }}>
              <View style={styles.brandTitleRow}>
                <Text style={styles.brandName}>ZeroPool</Text>
                <Badge label="v0.3.0" tone="blue" />
              </View>
              <Text style={styles.brandDesc}>
                Local file deduplication and compression vault. Stores shared data once while keeping every file accessible.
              </Text>
            </View>
          </Card>

          <Card>
            <Text style={styles.sectionTitle}>Vault Status</Text>
            <View style={styles.diagRow}>
              <Text style={styles.diagLabel}>Storage Engine</Text>
              <Badge
                label={nativeStatus?.nativeLoaded ? 'READY' : 'ERROR'}
                tone={nativeStatus?.nativeLoaded ? 'green' : 'red'}
              />
            </View>
            <View style={styles.diagRow}>
              <Text style={styles.diagLabel}>All-Files Access</Text>
              <Badge
                label={nativeStatus?.hasStoragePermission ? 'GRANTED' : 'MISSING'}
                tone={nativeStatus?.hasStoragePermission ? 'green' : 'amber'}
              />
            </View>
            <View style={[styles.diagRow, { borderBottomWidth: 0 }]}>
              <Text style={styles.diagLabel}>Device Storage</Text>
              <Text style={styles.diagValue} numberOfLines={1}>
                {nativeStatus?.rootStorage || 'N/A'}
              </Text>
            </View>
            {nativeStatus?.loadError ? (
              <Text style={styles.errBox}>{nativeStatus.loadError}</Text>
            ) : null}
            {nativeStatus && !nativeStatus.hasStoragePermission ? (
              <PrimaryButton
                label="Grant Storage Access"
                icon="shield-checkmark-outline"
                onPress={handleRequestPermission}
                style={{ marginTop: 12 }}
              />
            ) : null}
          </Card>
        </ScrollView>
      )}

      {/* Bottom Tab Bar */}
      <View style={styles.tabBar}>
        {[
          { key: 'files' as TabKey, label: 'Vault', icon: 'layers', iconOutline: 'layers-outline' },
          { key: 'browse' as TabKey, label: 'Browse', icon: 'folder', iconOutline: 'folder-outline' },
          { key: 'settings' as TabKey, label: 'About', icon: 'information-circle', iconOutline: 'information-circle-outline' },
        ].map((tab) => {
          const active = activeTab === tab.key;
          return (
            <TouchableOpacity
              key={tab.key}
              style={styles.tabItem}
              onPress={() => setActiveTab(tab.key)}
              activeOpacity={0.8}
            >
              <View style={[styles.tabPill, active && styles.tabPillActive]}>
                <AppIcon
                  name={(active ? tab.icon : tab.iconOutline) as IconName}
                  size={20}
                  color={active ? ZP_COLORS.blueDark : ZP_COLORS.inkSecondary}
                />
              </View>
              <Text style={[styles.tabTxt, active && styles.tabTxtActive]}>{tab.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      <ScanningOverlay
        visible={scanning}
        title={scanTitle}
        progress={queueProgress}
        onCancel={() => {
          cancelQueueRef.current = true;
        }}
      />
      <StrategySearchModal
        visible={optModalOpen}
        folderPath={currentDir}
        result={optResult}
        existingFiles={files}
        onClose={() => setOptModalOpen(false)}
        onSaveSelected={handleSaveSelected}
      />

      {/* File Preview / Edit Modal */}
      <Modal
        visible={!!selectedFile}
        animationType="slide"
        transparent
        onRequestClose={() => setSelectedFile(null)}
      >
        <View style={styles.modalBackdrop}>
          <View style={styles.modalSheet}>
            <View style={styles.modalHeader}>
              <View style={{ flex: 1 }}>
                <Text style={styles.modalTitle} numberOfLines={1}>
                  {selectedFile?.name}
                </Text>
                <Text style={styles.modalSub}>
                  {formatBytes(selectedFile?.size ?? 0)} • Restored on demand
                </Text>
              </View>
              <TouchableOpacity
                style={styles.closeModalBtn}
                onPress={() => setSelectedFile(null)}
              >
                <AppIcon name="close" size={20} color={ZP_COLORS.inkSecondary} />
              </TouchableOpacity>
            </View>

            <TextInput
              style={styles.previewInput}
              multiline
              value={editText}
              onChangeText={setEditText}
              textAlignVertical="top"
            />

            <View style={styles.modalActions}>
              <PrimaryButton
                label="Close"
                variant="secondary"
                onPress={() => setSelectedFile(null)}
                style={{ flex: 1 }}
              />
              {selectedFile && /\.(txt|md|json|csv|log)$/i.test(selectedFile.name) ? (
                <PrimaryButton
                  label="Save Edit"
                  icon="save-outline"
                  onPress={handleSaveEdit}
                  style={{ flex: 1 }}
                />
              ) : null}
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: ZP_COLORS.bg,
  },
  scroll: {
    flex: 1,
  },
  scrollContent: {
    padding: 16,
    gap: 12,
    paddingBottom: 28,
  },
  headerIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 10,
    backgroundColor: ZP_COLORS.blueLight,
    borderWidth: 1,
    borderColor: ZP_COLORS.blueBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  permCard: {
    backgroundColor: ZP_COLORS.amberLight,
    borderColor: ZP_COLORS.amberBorder,
  },
  permRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  permIconWrap: {
    width: 42,
    height: 42,
    borderRadius: 12,
    backgroundColor: ZP_COLORS.white,
    borderWidth: 1,
    borderColor: ZP_COLORS.amberBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  permTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: ZP_COLORS.ink,
  },
  permSub: {
    fontSize: 12,
    color: ZP_COLORS.inkSecondary,
    marginTop: 2,
    lineHeight: 17,
  },
  metricGrid: {
    flexDirection: 'row',
    gap: 10,
  },
  cardTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 10,
  },
  sectionTitle: {
    fontSize: 14,
    fontWeight: '800',
    color: ZP_COLORS.ink,
  },
  sectionSubRight: {
    fontSize: 12,
    fontWeight: '700',
    color: ZP_COLORS.blueDark,
  },
  barTrack: {
    height: 10,
    borderRadius: 5,
    backgroundColor: ZP_COLORS.surface,
    flexDirection: 'row',
    overflow: 'hidden',
  },
  barSeg: {
    height: '100%',
  },
  legendGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
    marginTop: 10,
  },
  legendItem: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  legendTxt: {
    fontSize: 11,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
  },
  actionRow: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: ZP_COLORS.surface,
    borderRadius: 12,
    paddingHorizontal: 12,
    height: 42,
    gap: 8,
  },
  searchInput: {
    flex: 1,
    color: ZP_COLORS.ink,
    fontSize: 14,
    fontWeight: '500',
  },
  chipRow: {
    flexDirection: 'row',
    gap: 8,
    marginTop: 10,
  },
  filterChip: {
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: ZP_COLORS.surface,
    borderWidth: 1,
    borderColor: ZP_COLORS.border,
  },
  filterChipActive: {
    backgroundColor: ZP_COLORS.blueLight,
    borderColor: ZP_COLORS.blueBorder,
  },
  filterChipTxt: {
    fontSize: 12,
    fontWeight: '700',
    color: ZP_COLORS.inkSecondary,
  },
  filterChipTxtActive: {
    color: ZP_COLORS.blueDark,
  },
  listHeader: {
    marginTop: 4,
    paddingHorizontal: 2,
  },
  fileCard: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: 12,
    gap: 10,
  },
  fileMain: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  fileIconWrap: {
    width: 42,
    height: 42,
    borderRadius: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  fileName: {
    fontSize: 14,
    fontWeight: '700',
    color: ZP_COLORS.ink,
  },
  fileMetaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginTop: 4,
  },
  fileMeta: {
    fontSize: 11,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
  },
  fileActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconActionBtn: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: ZP_COLORS.surface,
    alignItems: 'center',
    justifyContent: 'center',
  },
  pathText: {
    fontSize: 12,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
    backgroundColor: ZP_COLORS.surface,
    padding: 10,
    borderRadius: 10,
  },
  upPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: ZP_COLORS.blueLight,
    borderColor: ZP_COLORS.blueBorder,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
  },
  upPillTxt: {
    fontSize: 11,
    fontWeight: '700',
    color: ZP_COLORS.blueDark,
  },
  quickChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 10,
    backgroundColor: ZP_COLORS.blueLight,
    borderWidth: 1,
    borderColor: ZP_COLORS.blueBorder,
  },
  quickChipTxt: {
    fontSize: 12,
    fontWeight: '700',
    color: ZP_COLORS.blueDark,
  },
  folderCard: {
    padding: 12,
  },
  folderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  folderIconWrap: {
    width: 38,
    height: 38,
    borderRadius: 11,
    backgroundColor: ZP_COLORS.blueLight,
    borderWidth: 1,
    borderColor: ZP_COLORS.blueBorder,
    alignItems: 'center',
    justifyContent: 'center',
  },
  folderName: {
    flex: 1,
    fontSize: 14,
    fontWeight: '700',
    color: ZP_COLORS.ink,
  },
  brandCard: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
  },
  brandLogoFrame: {
    width: 60,
    height: 60,
    borderRadius: 16,
    backgroundColor: ZP_COLORS.blueLight,
    borderWidth: 1,
    borderColor: ZP_COLORS.blueBorder,
    padding: 4,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brandLogo: {
    width: '100%',
    height: '100%',
    borderRadius: 12,
  },
  brandTitleRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  brandName: {
    fontSize: 18,
    fontWeight: '800',
    color: ZP_COLORS.ink,
  },
  brandDesc: {
    fontSize: 12,
    color: ZP_COLORS.inkSecondary,
    marginTop: 4,
    lineHeight: 17,
  },
  diagRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: ZP_COLORS.border,
    gap: 10,
  },
  diagLabel: {
    fontSize: 13,
    fontWeight: '600',
    color: ZP_COLORS.ink,
    flex: 1,
  },
  diagValue: {
    fontSize: 12,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
    maxWidth: '50%',
  },
  errBox: {
    marginTop: 8,
    padding: 10,
    borderRadius: 10,
    backgroundColor: ZP_COLORS.redLight,
    color: ZP_COLORS.red,
    fontSize: 12,
    fontWeight: '600',
  },
  stageRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    paddingVertical: 10,
    borderBottomWidth: 1,
    borderBottomColor: ZP_COLORS.border,
  },
  stageTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: ZP_COLORS.ink,
  },
  stageDesc: {
    fontSize: 12,
    color: ZP_COLORS.inkSecondary,
    marginTop: 2,
  },
  tabBar: {
    flexDirection: 'row',
    backgroundColor: ZP_COLORS.white,
    borderTopWidth: 1,
    borderTopColor: ZP_COLORS.border,
    paddingTop: 8,
    paddingBottom: 10,
  },
  tabItem: {
    flex: 1,
    alignItems: 'center',
    gap: 3,
  },
  tabPill: {
    paddingHorizontal: 18,
    paddingVertical: 4,
    borderRadius: 999,
  },
  tabPillActive: {
    backgroundColor: ZP_COLORS.blueLight,
  },
  tabTxt: {
    fontSize: 11,
    fontWeight: '600',
    color: ZP_COLORS.inkSecondary,
  },
  tabTxtActive: {
    color: ZP_COLORS.blueDark,
    fontWeight: '800',
  },
  modalBackdrop: {
    flex: 1,
    backgroundColor: 'rgba(32, 33, 36, 0.45)',
    justifyContent: 'flex-end',
  },
  modalSheet: {
    backgroundColor: ZP_COLORS.white,
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    padding: 20,
    maxHeight: '82%',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    marginBottom: 12,
  },
  modalTitle: {
    fontSize: 16,
    fontWeight: '800',
    color: ZP_COLORS.ink,
  },
  modalSub: {
    fontSize: 12,
    color: ZP_COLORS.inkSecondary,
    marginTop: 2,
  },
  closeModalBtn: {
    padding: 8,
    borderRadius: 20,
    backgroundColor: ZP_COLORS.surface,
  },
  previewInput: {
    minHeight: 220,
    maxHeight: 340,
    backgroundColor: ZP_COLORS.bg,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: ZP_COLORS.border,
    padding: 12,
    color: ZP_COLORS.ink,
    fontSize: 13,
    lineHeight: 19,
  },
  modalActions: {
    flexDirection: 'row',
    gap: 10,
    marginTop: 14,
  },
});
