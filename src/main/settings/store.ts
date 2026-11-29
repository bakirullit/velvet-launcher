import { app } from 'electron'
import { mkdir, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import type { LauncherSettings } from '../../shared/types'

const DEFAULT_SETTINGS = (): LauncherSettings => ({
  memoryGb: 8,
  manifestUrl: 'http://127.0.0.1:8080/manifest.json',
  serverAddress: 'mc.y-not-devs.com',
  serverName: 'AITU Gaming — NorthGrid',
  authHubUrl: 'https://aitu-gaming-hub.y-not-devs.com',
  gameDir: join(app.getPath('userData'), 'instance'),
  javaArgsExtra: '',
  minimizeOnLaunch: true,
  autoConnectServer: false,
})

function getSettingsPath(): string {
  return join(app.getPath('userData'), 'settings.json')
}

export async function loadSettings(): Promise<LauncherSettings> {
  const defaults = DEFAULT_SETTINGS()
  try {
    const raw = await readFile(getSettingsPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<LauncherSettings>
    return {
      ...defaults,
      ...parsed,
      memoryGb:
        typeof parsed.memoryGb === 'number' && parsed.memoryGb >= 2 && parsed.memoryGb <= 64
          ? parsed.memoryGb
          : defaults.memoryGb,
    }
  } catch {
    return defaults
  }
}

export async function saveSettings(partial: Partial<LauncherSettings>): Promise<LauncherSettings> {
  const current = await loadSettings()
  const updated: LauncherSettings = {
    ...current,
    ...partial,
  }
  await mkdir(app.getPath('userData'), { recursive: true })
  await writeFile(getSettingsPath(), JSON.stringify(updated, null, 2), 'utf8')
  return updated
}

