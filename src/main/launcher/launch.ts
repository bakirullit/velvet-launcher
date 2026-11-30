import { launch } from '@xmcl/core'
import type { ChildProcess } from 'child_process'
import type { BrowserWindow } from 'electron'
import { existsSync } from 'fs'
import { readdir, readFile, stat } from 'fs/promises'
import { join } from 'path'
import type { AuthAccount, GameExitInfo, LauncherSettings } from '../../shared/types'

export interface LaunchClientParams {
  gameDir: string
  javaPath: string
  versionId: string
  account: AuthAccount
  settings: LauncherSettings
  mainWindow: BrowserWindow | null
  onLog: (line: string) => void
  onExit: (info: GameExitInfo) => void
}

async function findLatestCrashReport(
  gameDir: string,
  startedAtMs: number,
): Promise<{ path: string | null; summary: string | null }> {
  const crashDir = join(gameDir, 'crash-reports')
  if (!existsSync(crashDir)) return { path: null, summary: null }

  try {
    const files = await readdir(crashDir)
    let newestPath: string | null = null
    let newestMtime = startedAtMs - 2000

    for (const file of files) {
      if (!file.endsWith('.txt')) continue
      const full = join(crashDir, file)
      const st = await stat(full)
      if (st.mtimeMs > newestMtime) {
        newestMtime = st.mtimeMs
        newestPath = full
      }
    }

    if (!newestPath) return { path: null, summary: null }
    const content = await readFile(newestPath, 'utf8')
    const lines = content.split('\n').slice(0, 20).join('\n')
    return { path: newestPath, summary: lines }
  } catch {
    return { path: null, summary: null }
  }
}

function createLineSplitter(onLine: (line: string) => void): {
  push: (chunk: Buffer) => void
  flush: () => void
} {
  let remainder = ''
  return {
    push(chunk: Buffer) {
      remainder += chunk.toString('utf8')
      const lines = remainder.split(/\r?\n/)
      remainder = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) {
          onLine(line)
        }
      }
    },
    flush() {
      if (remainder.trim()) {
        onLine(remainder)
      }
      remainder = ''
    },
  }
}

export async function launchMinecraftClient(params: LaunchClientParams): Promise<ChildProcess> {
  const { gameDir, javaPath, versionId, account, settings, mainWindow, onLog, onExit } = params
  const startedAtMs = Date.now()

  const extraUserArgs = settings.javaArgsExtra
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean)

  const maxMemoryMb = Math.max(2048, Math.round(settings.memoryGb * 1024))
  const minMemoryMb = Math.max(1024, Math.min(4096, Math.floor(maxMemoryMb / 2)))

  const extraJVMArgs = [
    '-XX:+UseZGC',
    '-XX:+ZGenerational',
    `-Daitu.session.token=${account.accessToken}`,
    ...extraUserArgs,
  ]

  const child = await launch({
    gamePath: gameDir,
    resourcePath: gameDir,
    javaPath,
    version: versionId,
    launcherName: 'Velvet Launcher',
    launcherBrand: 'AITU Gaming',
    gameProfile: {
      name: account.username,
      id: account.uuid,
    },
    accessToken: account.accessToken,
    quickPlayMultiplayer:
      settings.autoConnectServer && settings.serverAddress.trim()
        ? settings.serverAddress.trim()
        : undefined,
    minMemory: minMemoryMb,
    maxMemory: maxMemoryMb,
    extraJVMArgs,
  })

  if (settings.minimizeOnLaunch && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.minimize()
  }

  onLog(`[MC] Запущен процесс (PID: ${child.pid ?? 'unknown'}, RAM: ${minMemoryMb}-${maxMemoryMb} MiB, Версия: ${versionId})`)

  const stdoutSplitter = createLineSplitter((line) => onLog(line))
  const stderrSplitter = createLineSplitter((line) => onLog(`[STDERR] ${line}`))

  child.stdout?.on('data', (chunk: Buffer) => stdoutSplitter.push(chunk))
  child.stderr?.on('data', (chunk: Buffer) => stderrSplitter.push(chunk))

  child.on('error', (err) => {
    onLog(`[MC:ERROR] Ошибка процесса игры: ${err.message}`)
  })

  child.on('close', async (code, signal) => {
    stdoutSplitter.flush()
    stderrSplitter.flush()
    onLog(`[MC] Процесс завершён (code=${code ?? 'null'}, signal=${signal ?? 'null'})`)
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.focus()
    }

    const crash =
      code !== 0
        ? await findLatestCrashReport(gameDir, startedAtMs)
        : { path: null, summary: null }

    onExit({
      code,
      signal,
      crashReportPath: crash.path,
      crashSummary: crash.summary,
    })
  })

  return child
}

