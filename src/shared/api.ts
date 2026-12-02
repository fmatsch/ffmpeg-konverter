import type { AppSettings, Job, JobUpdatePayload, MediaInfo, Preset, StartQueueRequest, UpdateInfo } from './types';

export interface ConverterApi {
  selectInputFiles: () => Promise<string[]>;
  selectOutputDir: () => Promise<string | null>;
  probeFile: (path: string) => Promise<MediaInfo>;
  getPathForFile: (file: File) => string;

  startQueue: (request: StartQueueRequest) => Promise<void>;
  cancelJob: (id: string) => Promise<void>;
  cancelAll: () => Promise<void>;
  pauseJob: (id: string) => Promise<void>;
  resumeJob: (id: string) => Promise<void>;

  onJobUpdate: (callback: (payload: JobUpdatePayload) => void) => () => void;
  onWatchJobAdded: (callback: (job: Job) => void) => () => void;
  onLanguageChanged: (callback: (lang: AppSettings['language']) => void) => () => void;

  checkForUpdate: () => Promise<UpdateInfo | null>;
  openDownloadPage: () => Promise<void>;

  getAppSettings: () => Promise<AppSettings>;
  setAppSettings: (settings: AppSettings) => Promise<void>;

  getPresets: () => Promise<Preset[]>;
  savePreset: (preset: Omit<Preset, 'id' | 'builtIn'>) => Promise<Preset>;
  deletePreset: (id: string) => Promise<void>;

  openPath: (path: string) => Promise<void>;
  showItemInFolder: (path: string) => Promise<void>;
}
