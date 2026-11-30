import { app } from 'electron'
import { mkdir, readFile, writeFile } from 'fs/promises'
import { join } from 'path'
import type { LauncherSettings } from '../../shared/types'

export const DEFAULT_MANIFEST_URL = 'https://cdn.y-not-devs.com/manifest.json'
export const DEFAULT_SERVER_ADDRESS = 'mc.y-not-devs.com'
export const DEFAULT_AUTH_HUB_URL = 'https://aitu-gaming-hub.y-not-devs.com'

const DEFAULT_SETTINGS = (): LauncherSettings => ({
  memoryGb: 8,
  manifestUrl: DEFAULT_MANIFEST_URL,
  serverAddress: DEFAULT_SERVER_ADDRESS,
  serverName: 'AITU Gaming — NorthGrid',
  authHubUrl: DEFAULT_AUTH_HUB_URL,
  gameDir: join(app.getPath('userData'), 'instance'),
  javaArgsExtra: '',
  minimizeOnLaunch: true,
  autoConnectServer: false,
})

function getSettingsPath(): string {
  return join(app.getPath('userData'), 'settings.json')
}

function isLegacyLocalUrl(url: string | undefined): boolean {
  if (!url || !url.trim()) return true
  return /127\.0\.0\.1|localhost/i.test(url)
}

function isLegacyAuthHubUrl(url: string | undefined): boolean {
  if (!url || !url.trim()) return true
  return /hub\.aitu-gaming\.kz|127\.0\.0\.1|localhost/i.test(url)
}

function isLegacyServerAddress(addr: string | undefined): boolean {
  if (!addr || !addr.trim()) return true
  return /play\.aitu-gaming\.kz/i.test(addr)
}

export async function loadSettings(): Promise<LauncherSettings> {
  const defaults = DEFAULT_SETTINGS()
  try {
    const raw = await readFile(getSettingsPath(), 'utf8')
    const parsed = JSON.parse(raw) as Partial<LauncherSettings>
    let migrated = false

    let manifestUrl = parsed.manifestUrl
    if (isLegacyLocalUrl(manifestUrl)) {
      manifestUrl = defaults.manifestUrl
      if (parsed.manifestUrl !== defaults.manifestUrl) migrated = true
    }

    let authHubUrl = parsed.authHubUrl
    if (isLegacyAuthHubUrl(authHubUrl)) {
      authHubUrl = defaults.authHubUrl
      if (parsed.authHubUrl !== defaults.authHubUrl) migrated = true
    }

    let serverAddress = parsed.serverAddress
    if (isLegacyServerAddress(serverAddress)) {
      serverAddress = defaults.serverAddress
      if (parsed.serverAddress !== defaults.serverAddress) migrated = true
    }

    const result: LauncherSettings = {
      ...defaults,
      ...parsed,
      manifestUrl: manifestUrl ?? defaults.manifestUrl,
      authHubUrl: authHubUrl ?? defaults.authHubUrl,
      serverAddress: serverAddress ?? defaults.serverAddress,
      memoryGb:
        typeof parsed.memoryGb === 'number' && parsed.memoryGb >= 2 && parsed.memoryGb <= 64
          ? parsed.memoryGb
          : defaults.memoryGb,
    }

    if (migrated) {
      await mkdir(app.getPath('userData'), { recursive: true })
      await writeFile(getSettingsPath(), JSON.stringify(result, null, 2), 'utf8')
    }

    return result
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
