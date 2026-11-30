import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron'
import os from 'node:os'
import path from 'node:path'

// Жёстко задаём имя и путь данных до app.whenReady()
app.setName('VelvetLauncher')
const customDataDir = process.platform === 'linux'
  ? path.join(os.homedir(), '.local', 'share', 'VelvetLauncher')
  : path.join(app.getPath('appData'), 'VelvetLauncher')

app.setPath('userData', customDataDir)

import type { ChildProcess } from 'child_process'
import { existsSync } from 'fs'
import { cp, mkdir, readdir, rm } from 'fs/promises'
import { totalmem } from 'os'
import { join, resolve } from 'path'
import type {
  GameExitInfo,
  LauncherPrimaryState,
  LauncherSettings,
  LauncherStatusSnapshot,
  ProgressPayload,
} from '../shared/types'
import {
  clearAccount,
  ensureValidSession,
  loadAccount,
  requestAuthCode,
  verifyAuthCode,
  writeMinecraftSessionFile,
} from './auth/aituAuth'
import { ensureJava21, getRuntimeJavaExe } from './launcher/java'
import { launchMinecraftClient } from './launcher/launch'
import {
  ensureMinecraftAndNeoForge,
  MINECRAFT_VERSION,
  NEOFORGE_VERSION,
} from './launcher/neoforge'
import { fetchRemoteManifest, readLocalPackState, syncModpack } from './launcher/sync'
import {
  appendLog,
  clearLogHistory,
  getLogHistory,
  logError,
  logInfo,
  setLogEmitter,
} from './logger'
import { loadSettings, saveSettings } from './settings/store'

let mainWindow: BrowserWindow | null = null
let activeChild: ChildProcess | null = null
let isWorking = false
let lastError: string | null = null
let cachedRemoteVersion: string | null = null

function sendToRenderer(channel: string, payload: unknown): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload)
  }
}

let lastLoggedProgressKey = ''

function emitProgress(payload: ProgressPayload): void {
  sendToRenderer('launcher:progress', payload)
  const key = `${payload.stage}:${payload.message}`
  if (payload.stage !== 'idle' && key !== lastLoggedProgressKey) {
    lastLoggedProgressKey = key
    if (payload.stage === 'error') {
      logError('PROGRESS', payload.message)
    } else {
      logInfo(payload.stage.toUpperCase(), payload.message)
    }
  }
}

function getRuntimeBaseDir(): string {
  return app.getPath('userData')
}

async function computePrimaryState(settings: LauncherSettings): Promise<{
  primaryState: LauncherPrimaryState
  installedPackVersion: string | null
  remotePackVersion: string | null
}> {
  if (activeChild) {
    return {
      primaryState: 'running',
      installedPackVersion: (await readLocalPackState(settings.gameDir))?.packVersion ?? null,
      remotePackVersion: cachedRemoteVersion,
    }
  }
  if (isWorking) {
    return {
      primaryState: 'working',
      installedPackVersion: (await readLocalPackState(settings.gameDir))?.packVersion ?? null,
      remotePackVersion: cachedRemoteVersion,
    }
  }

  const localState = await readLocalPackState(settings.gameDir)
  const javaExists = existsSync(getRuntimeJavaExe(getRuntimeBaseDir()))
  const installedVersion = localState?.packVersion ?? null

  if (!installedVersion || !javaExists) {
    return {
      primaryState: 'needs_install',
      installedPackVersion: installedVersion,
      remotePackVersion: cachedRemoteVersion,
    }
  }

  if (cachedRemoteVersion && cachedRemoteVersion !== installedVersion) {
    return {
      primaryState: 'needs_update',
      installedPackVersion: installedVersion,
      remotePackVersion: cachedRemoteVersion,
    }
  }

  return {
    primaryState: 'ready',
    installedPackVersion: installedVersion,
    remotePackVersion: cachedRemoteVersion,
  }
}

async function buildStatusSnapshot(): Promise<LauncherStatusSnapshot> {
  const [settings, account] = await Promise.all([loadSettings(), loadAccount()])
  const stateInfo = await computePrimaryState(settings)

  return {
    ...stateInfo,
    minecraftVersion: MINECRAFT_VERSION,
    neoforgeVersion: NEOFORGE_VERSION,
    appVersion: app.getVersion(),
    totalSystemMemoryGb: Math.max(4, Math.round(totalmem() / (1024 * 1024 * 1024))),
    account: account
      ? {
          id: account.id,
          username: account.username,
          uuid: account.uuid,
          telegramId: account.telegramId,
          telegramTag: account.telegramTag,
          expiresAt: account.expiresAt,
          avatarUrl: account.avatarUrl,
        }
      : null,
    settings,
    lastError,
  }
}

async function pushStatus(): Promise<LauncherStatusSnapshot> {
  const snapshot = await buildStatusSnapshot()
  sendToRenderer('launcher:status', snapshot)
  return snapshot
}

async function refreshRemoteVersion(): Promise<void> {
  const settings = await loadSettings()
  logInfo('UPDATE', `Проверка манифеста: ${settings.manifestUrl}`)
  try {
    const manifest = await fetchRemoteManifest(settings.manifestUrl)
    cachedRemoteVersion = manifest.packVersion
    lastError = null
    logInfo('UPDATE', `Удалённая версия сборки: ${manifest.packVersion} (${manifest.files.length} файлов)`)
  } catch (err) {
    // Keep launcher usable offline if local installation is already present
    cachedRemoteVersion = null
    const msg = err instanceof Error ? err.message : String(err)
    logError('UPDATE', msg)
    const localState = await readLocalPackState(settings.gameDir)
    if (!localState) {
      lastError = msg
    }
  }
}

async function runInstallOrUpdate(): Promise<void> {
  const settings = await loadSettings()
  const baseDir = getRuntimeBaseDir()

  const javaPath = await ensureJava21(baseDir, emitProgress)
  await ensureMinecraftAndNeoForge(settings.gameDir, javaPath, emitProgress)
  const manifest = await syncModpack(
    settings.gameDir,
    settings.manifestUrl,
    settings.serverName,
    settings.serverAddress,
    emitProgress,
  )
  cachedRemoteVersion = manifest.packVersion
}

async function runLaunch(): Promise<void> {
  const settings = await loadSettings()
  const account = await ensureValidSession(settings.authHubUrl)
  const baseDir = getRuntimeBaseDir()

  emitProgress({
    stage: 'launching',
    message: 'Подготовка запуска Minecraft 1.21.1...',
    percent: -1,
  })

  const javaPath = await ensureJava21(baseDir, emitProgress)
  const versionId = await ensureMinecraftAndNeoForge(settings.gameDir, javaPath, emitProgress)
  await writeMinecraftSessionFile(settings.gameDir, account)

  activeChild = await launchMinecraftClient({
    gameDir: settings.gameDir,
    javaPath,
    versionId,
    account,
    settings,
    mainWindow,
    onLog: (line) => appendLog(line),
    onExit: (info: GameExitInfo) => {
      activeChild = null
      if (info.code !== 0 && info.code !== null) {
        lastError = info.crashReportPath
          ? `Игра завершилась с кодом ${info.code}. Краш-репорт: ${info.crashReportPath}`
          : `Игра завершилась с кодом ${info.code}`
      }
      sendToRenderer('launcher:gameExit', info)
      emitProgress({ stage: 'idle', message: 'Готов к запуску', percent: 0 })
      void pushStatus()
    },
  })

  emitProgress({
    stage: 'running',
    message: 'Игра запущена',
    percent: 100,
  })
}

function registerIpcHandlers(): void {
  ipcMain.handle('launcher:getStatus', async () => {
    return buildStatusSnapshot()
  })

  ipcMain.handle('launcher:checkUpdates', async () => {
    await refreshRemoteVersion()
    return pushStatus()
  })

  ipcMain.handle('launcher:primaryAction', async () => {
    if (isWorking || activeChild) return buildStatusSnapshot()
    const settings = await loadSettings()
    const stateInfo = await computePrimaryState(settings)

    isWorking = true
    lastError = null
    await pushStatus()

    try {
      if (stateInfo.primaryState === 'needs_install' || stateInfo.primaryState === 'needs_update') {
        await runInstallOrUpdate()
      } else if (stateInfo.primaryState === 'ready') {
        await runLaunch()
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      emitProgress({ stage: 'error', message: lastError, percent: 0 })
    } finally {
      isWorking = false
      await pushStatus()
    }
    return buildStatusSnapshot()
  })

  ipcMain.handle(
    'launcher:requestAuthCode',
    async (_event, telegramTag: string, minecraftNickname: string) => {
      lastError = null
      const settings = await loadSettings()
      return requestAuthCode(settings.authHubUrl, telegramTag, minecraftNickname)
    },
  )

  ipcMain.handle(
    'launcher:verifyAuthCode',
    async (_event, telegramTag: string, code: string, minecraftNickname: string) => {
      lastError = null
      const settings = await loadSettings()
      try {
        const account = await verifyAuthCode(
          settings.authHubUrl,
          telegramTag,
          code,
          minecraftNickname,
        )
        if (existsSync(settings.gameDir)) {
          await writeMinecraftSessionFile(settings.gameDir, account)
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        throw err
      } finally {
        await pushStatus()
      }
      return buildStatusSnapshot()
    },
  )

  ipcMain.handle('launcher:logout', async () => {
    const settings = await loadSettings()
    await clearAccount()
    await rm(join(settings.gameDir, 'config', 'aitu_session.json'), { force: true })
    return pushStatus()
  })

  ipcMain.handle('launcher:saveSettings', async (_event, partial: Partial<LauncherSettings>) => {
    await saveSettings(partial)
    await refreshRemoteVersion()
    return pushStatus()
  })

  ipcMain.handle('launcher:openGameDir', async () => {
    const settings = await loadSettings()
    await mkdir(settings.gameDir, { recursive: true })
    const err = await shell.openPath(settings.gameDir)
    if (err) {
      throw new Error(`Не удалось открыть папку: ${err}`)
    }
  })

  ipcMain.handle('launcher:verifyAndRepair', async () => {
    if (isWorking || activeChild) return buildStatusSnapshot()
    isWorking = true
    lastError = null
    await pushStatus()
    try {
      await runInstallOrUpdate()
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
      emitProgress({ stage: 'error', message: lastError, percent: 0 })
    } finally {
      isWorking = false
      await pushStatus()
    }
    return buildStatusSnapshot()
  })

  ipcMain.handle('launcher:chooseGameDir', async () => {
    if (isWorking || activeChild) return buildStatusSnapshot()
    const settings = await loadSettings()
    const result = await dialog.showOpenDialog(mainWindow!, {
      title: 'Выберите новую папку данных Velvet Launcher',
      defaultPath: settings.gameDir,
      properties: ['openDirectory', 'createDirectory'],
    })
    const targetDir = result.filePaths[0]
    if (!result.canceled && targetDir && resolve(targetDir) !== resolve(settings.gameDir)) {
      isWorking = true
      lastError = null
      await pushStatus()
      try {
        const oldDir = settings.gameDir
        await mkdir(targetDir, { recursive: true })
        if (existsSync(oldDir)) {
          const entries = await readdir(oldDir)
          if (entries.length > 0) {
            emitProgress({
              stage: 'sync',
              message: 'Перенос файлов сборки в новую папку...',
              percent: -1,
            })
            await cp(oldDir, targetDir, { recursive: true, force: true })
            await rm(oldDir, { recursive: true, force: true })
          }
        }
        await saveSettings({ gameDir: targetDir })
        await refreshRemoteVersion()
        emitProgress({ stage: 'idle', message: 'Папка данных перенесена', percent: 100 })
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err)
        emitProgress({ stage: 'error', message: lastError, percent: 0 })
      } finally {
        isWorking = false
      }
    }
    return pushStatus()
  })

  ipcMain.handle('launcher:openExternal', async (_event, url: string) => {
    if (url.startsWith('https://') || url.startsWith('http://')) {
      await shell.openExternal(url)
    }
  })

  ipcMain.handle('launcher:getLogs', () => {
    return getLogHistory()
  })

  ipcMain.handle('launcher:clearLogs', () => {
    clearLogHistory()
  })

  ipcMain.handle('launcher:windowControl', (_event, action: 'minimize' | 'close') => {
    if (!mainWindow || mainWindow.isDestroyed()) return
    const win = mainWindow
    if (action === 'minimize') {
      setImmediate(() => {
        if (!win.isDestroyed() && win.isMinimizable()) {
          win.minimize()
        }
      })
    } else if (action === 'close') {
      setImmediate(() => {
        if (!win.isDestroyed()) {
          win.close()
        }
      })
    }
  })
}

function createWindow(): void {
  mainWindow = new BrowserWindow({
    width: 960,
    height: 600,
    minWidth: 840,
    minHeight: 540,
    frame: false,
    backgroundColor: '#0D0D0F',
    title: 'Velvet Launcher — AITU Gaming',
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  })

  const devUrl = process.env.VITE_DEV_SERVER_URL
  if (devUrl) {
    void mainWindow.loadURL(devUrl)
  } else {
    void mainWindow.loadFile(resolve(__dirname, '../dist/index.html'))
  }
}

app.whenReady().then(async () => {
  setLogEmitter((line) => sendToRenderer('launcher:log', line))
  logInfo('LAUNCHER', `Velvet Launcher v${app.getVersion()} запущен (${process.platform}/${process.arch})`)
  registerIpcHandlers()
  createWindow()
  await refreshRemoteVersion()
  await pushStatus()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})
