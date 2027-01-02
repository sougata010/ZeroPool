import { NativeModules } from 'react-native';

export interface FileBinNativeInterface {
  getStatusJson(): Promise<string>;
  openStoragePermissionSettings(): Promise<boolean>;
  listDirectoryJson(dirPath: string): Promise<string>;
  estimateFolderJson(folderPath: string): Promise<string>;
  addFolderJson(folderPath: string, universal: boolean): Promise<string>;
  addBatchJson(folderPath: string, namesText: string, universal: boolean): Promise<string>;
  listFilesJson(): Promise<string>;
  readFileBase64(name: string): Promise<string>;
  modifyFileBase64(name: string, base64Data: string): Promise<string>;
  deleteFile(name: string): Promise<boolean>;
  runGc(): Promise<number>;
  getStatsJson(): Promise<string>;
}

export const NativeFileBin: FileBinNativeInterface | null =
  (NativeModules.FileBinNative as FileBinNativeInterface | undefined) ?? null;
