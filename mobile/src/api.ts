import { NativeFileBin } from './NativeFileBin';

export interface DriveFileItem {
  name: string;
  original_size: number;
  wrap_mode: number;
  segment_count: number;
  digest: string;
}

export interface DriveStats {
  file_count: number;
  raw_total_bytes: number;
  pool_bytes: number;
  live_bytes: number;
  reclaimable_bytes: number;
  index_bytes: number;
  savings_pct: number;
}

export interface StrategyEstimate {
  name: string;
  archive_bytes: number;
  saved_bytes: number;
  savings_pct: number;
  seconds: number;
  is_optimal: boolean;
}

export interface ScannedFileEntry {
  name: string;
  size: number;
}

export interface OptimizeResult {
  raw_total_bytes: number;
  sampled_bytes?: number;
  total_folder_bytes?: number;
  file_count: number;
  optimal_strategy: string;
  optimal_bytes: number;
  optimal_saved_bytes: number;
  optimal_savings_pct: number;
  strategies: StrategyEstimate[];
  files?: ScannedFileEntry[];
}

export interface NativeStatus {
  nativeLoaded: boolean;
  loadError: string | null;
  hasStoragePermission: boolean;
  rootStorage: string;
}

export interface DirectoryListing {
  current: string;
  parent: string;
  folders: Array<{ name: string; path: string }>;
}

export const WRAP_LABELS: Record<number, string> = {
  0: 'RAW',
  1: 'PDF-UNWRAP',
  2: 'ZIP/DOCX',
  3: 'PNG-PIXELS',
  4: 'EXE/BCJ',
};

const DEFAULT_API = 'http://127.0.0.1:8787';

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export class DriveClient {
  constructor(private apiBase: string = DEFAULT_API) {}

  get isNativeOffline(): boolean {
    return NativeFileBin !== null;
  }

  async getNativeStatus(): Promise<NativeStatus | null> {
    if (!NativeFileBin) return null;
    return JSON.parse(await NativeFileBin.getStatusJson());
  }

  async requestStoragePermission(): Promise<boolean> {
    if (!NativeFileBin) return true;
    return NativeFileBin.openStoragePermissionSettings();
  }

  async listDirectory(dirPath = ''): Promise<DirectoryListing> {
    if (!NativeFileBin) {
      return { current: dirPath || '/', parent: '', folders: [] };
    }
    return JSON.parse(await NativeFileBin.listDirectoryJson(dirPath));
  }

  async getStats(): Promise<DriveStats> {
    if (NativeFileBin) {
      return JSON.parse(await NativeFileBin.getStatsJson());
    }
    const res = await fetch(`${this.apiBase}/api/stats`);
    if (!res.ok) throw new Error('Failed to fetch drive stats');
    return res.json();
  }

  async listFiles(): Promise<DriveFileItem[]> {
    if (NativeFileBin) {
      const parsed = JSON.parse(await NativeFileBin.listFilesJson());
      return parsed.files ?? [];
    }
    const res = await fetch(`${this.apiBase}/api/files`);
    if (!res.ok) throw new Error('Failed to list files');
    const data = await res.json();
    return data.files ?? [];
  }

  async optimizeFolder(folder: string): Promise<OptimizeResult> {
    if (NativeFileBin) {
      return JSON.parse(await NativeFileBin.estimateFolderJson(folder));
    }
    const res = await fetch(`${this.apiBase}/api/optimize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder, allow_pool_lzma: true }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Optimize search failed');
    return data;
  }

  async addFolder(folder: string, universal = false): Promise<{ added: number; savings_pct: number; error?: string }> {
    if (NativeFileBin) {
      const parsed = JSON.parse(await NativeFileBin.addFolderJson(folder, universal));
      if (parsed.error) throw new Error(parsed.error);
      return parsed;
    }
    const res = await fetch(`${this.apiBase}/api/add-folder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ folder, universal }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Add folder failed');
    return data;
  }

  async addFileBatch(
    folder: string,
    names: string[],
    universal = true
  ): Promise<{ added: number; savings_pct: number; error?: string }> {
    if (NativeFileBin) {
      const parsed = JSON.parse(await NativeFileBin.addBatchJson(folder, names.join('\n'), universal));
      if (parsed.error) throw new Error(parsed.error);
      return parsed;
    }
    return this.addFolder(folder, universal);
  }

  async readFile(name: string): Promise<{ name: string; size: number; preview: string }> {
    if (NativeFileBin) {
      const b64 = await NativeFileBin.readFileBase64(name);
      const raw = typeof atob !== 'undefined' ? atob(b64) : '';
      return { name, size: raw.length, preview: raw.slice(0, 2048) };
    }
    const res = await fetch(`${this.apiBase}/api/read?name=${encodeURIComponent(name)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Read failed');
    return data;
  }

  async modifyTextFile(name: string, newText: string): Promise<void> {
    const b64 = typeof btoa !== 'undefined' ? btoa(unescape(encodeURIComponent(newText))) : '';
    if (NativeFileBin) {
      await NativeFileBin.modifyFileBase64(name, b64);
      return;
    }
    const res = await fetch(`${this.apiBase}/api/modify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, base64: b64 }),
    });
    if (!res.ok) throw new Error('Modify failed');
  }

  async deleteFile(name: string): Promise<void> {
    if (NativeFileBin) {
      await NativeFileBin.deleteFile(name);
      return;
    }
    const res = await fetch(`${this.apiBase}/api/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!res.ok) throw new Error('Delete failed');
  }

  async runGc(): Promise<number> {
    if (NativeFileBin) {
      return await NativeFileBin.runGc();
    }
    const res = await fetch(`${this.apiBase}/api/gc`, { method: 'POST', body: '{}' });
    const data = await res.json();
    return data.freed_bytes ?? 0;
  }
}
