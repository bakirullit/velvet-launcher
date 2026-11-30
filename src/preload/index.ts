import { contextBridge, ipcRenderer } from 'electron'
import type {
  GameExitInfo,
  LauncherSettings,
  LauncherStatusSnapshot,
  ProgressPayload,
} from '../shared/types'

export interface VelvetBridge {
  getStatus: () => Promise<LauncherStatusSnapshot>
  checkUpdates: () => Promise<LauncherStatusSnapshot>
  primaryAction: () => Promise<LauncherStatusSnapshot>
  requestAuthCode: (telegramTag: string, minecraftNickname: string) => Promise<{ message: string }>
  verifyAuthCode: (
    telegramTag: string,
    code: string,
    minecraftNickname: string,
  ) => Promise<LauncherStatusSnapshot>
  logout: () => Promise<LauncherStatusSnapshot>
  saveSettings: (partial: Partial<LauncherSettings>) => Promise<LauncherStatusSnapshot>
  openGameDir: () => Promise<void>
  verifyAndRepair: () => Promise<LauncherStatusSnapshot>
  chooseGameDir: () => Promise<LauncherStatusSnapshot>
  openExternal: (url: string) => Promise<void>
  windowControl: (action: 'minimize' | 'close') => Promise<void>
  getLogs: () => Promise<string[]>
  clearLogs: () => Promise<void>
  onStatus: (cb: (snapshot: LauncherStatusSnapshot) => void) => () => void
  onProgress: (cb: (progress: ProgressPayload) => void) => () => void
  onLog: (cb: (line: string) => void) => () => void
  onGameExit: (cb: (info: GameExitInfo) => void) => () => void
}

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => cb(payload)
  ipcRenderer.on(channel, listener)
  return () => ipcRenderer.removeListener(channel, listener)
}

const api: VelvetBridge = {
  getStatus: () => ipcRenderer.invoke('launcher:getStatus'),
  checkUpdates: () => ipcRenderer.invoke('launcher:checkUpdates'),
  primaryAction: () => ipcRenderer.invoke('launcher:primaryAction'),
  requestAuthCode: (telegramTag, minecraftNickname) =>
    ipcRenderer.invoke('launcher:requestAuthCode', telegramTag, minecraftNickname),
  verifyAuthCode: (telegramTag, code, minecraftNickname) =>
    ipcRenderer.invoke('launcher:verifyAuthCode', telegramTag, code, minecraftNickname),
  logout: () => ipcRenderer.invoke('launcher:logout'),
  saveSettings: (partial) => ipcRenderer.invoke('launcher:saveSettings', partial),
  openGameDir: () => ipcRenderer.invoke('launcher:openGameDir'),
  verifyAndRepair: () => ipcRenderer.invoke('launcher:verifyAndRepair'),
  chooseGameDir: () => ipcRenderer.invoke('launcher:chooseGameDir'),
  openExternal: (url) => ipcRenderer.invoke('launcher:openExternal', url),
  windowControl: (action) => ipcRenderer.invoke('launcher:windowControl', action),
  getLogs: () => ipcRenderer.invoke('launcher:getLogs'),
  clearLogs: () => ipcRenderer.invoke('launcher:clearLogs'),
  onStatus: (cb) => subscribe('launcher:status', cb),
  onProgress: (cb) => subscribe('launcher:progress', cb),
  onLog: (cb) => subscribe('launcher:log', cb),
  onGameExit: (cb) => subscribe('launcher:gameExit', cb),
}

contextBridge.exposeInMainWorld('velvet', api)

