export interface ManifestFileEntry {
  /** Relative POSIX path inside the Minecraft instance directory (e.g. "mods/example.jar") */
  path: string
  /** Lowercase hex SHA-256 checksum */
  sha256: string
  /** File size in bytes */
  size: number
  /** Download URL (absolute or relative to manifest base URL) */
  url: string
}

export interface DistributionManifest {
  packVersion: string
  minecraftVersion: string
  neoforgeVersion: string
  generatedAt: string
  files: ManifestFileEntry[]
}

export interface AuthAccount {
  id: string
  username: string
  uuid: string
  telegramId: number
  telegramTag: string
  accessToken: string
  refreshToken: string
  expiresAt: number
  avatarUrl?: string
}

export type LauncherPrimaryState =
  | 'needs_install'
  | 'needs_update'
  | 'ready'
  | 'working'
  | 'running'

export type InstallStage =
  | 'idle'
  | 'checking'
  | 'java'
  | 'minecraft'
  | 'neoforge'
  | 'sync'
  | 'cleanup'
  | 'overlay'
  | 'launching'
  | 'running'
  | 'error'

export interface ProgressPayload {
  stage: InstallStage
  message: string
  /** 0..100, or -1 for indeterminate */
  percent: number
  completedBytes?: number
  totalBytes?: number
  completedFiles?: number
  totalFiles?: number
}

export interface LauncherSettings {
  memoryGb: number
  manifestUrl: string
  serverAddress: string
  serverName: string
  authHubUrl: string
  gameDir: string
  javaArgsExtra: string
  minimizeOnLaunch: boolean
  autoConnectServer: boolean
}

export interface LauncherStatusSnapshot {
  primaryState: LauncherPrimaryState
  installedPackVersion: string | null
  remotePackVersion: string | null
  minecraftVersion: string
  neoforgeVersion: string
  appVersion: string
  totalSystemMemoryGb: number
  account: Omit<AuthAccount, 'accessToken' | 'refreshToken'> | null
  settings: LauncherSettings
  lastError: string | null
}

export interface GameExitInfo {
  code: number | null
  signal: string | null
  crashReportPath: string | null
  crashSummary: string | null
}

