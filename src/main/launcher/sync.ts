import { deserializeSync, serializeSync } from '@xmcl/nbt'
import { app } from 'electron'
import { createHash } from 'crypto'
import { createReadStream, createWriteStream, existsSync } from 'fs'
import { copyFile, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'fs/promises'
import { dirname, join, posix, relative, resolve, sep } from 'path'
import { pipeline } from 'stream/promises'
import { Transform } from 'stream'
import { request } from 'undici'
import type {
  DistributionManifest,
  ManifestFileEntry,
  ProgressPayload,
} from '../../shared/types'

const STATE_FILE = '.velvet-pack-state.json'
const OVERLAY_MOD_NAME = 'aitu_auth_client.jar'

export interface LocalPackState {
  packVersion: string
  syncedAt: string
}

interface ServerDatEntry {
  name: string
  ip: string
  acceptTextures?: number
}

interface ServersDatRoot {
  servers: ServerDatEntry[]
}

export async function readLocalPackState(gameDir: string): Promise<LocalPackState | null> {
  try {
    const raw = await readFile(join(gameDir, STATE_FILE), 'utf8')
    return JSON.parse(raw) as LocalPackState
  } catch {
    return null
  }
}

export async function fetchRemoteManifest(manifestUrl: string): Promise<DistributionManifest> {
  const res = await request(manifestUrl, {
    method: 'GET',
    headers: { accept: 'application/json', 'user-agent': 'VelvetLauncher/1.0' },
    headersTimeout: 15_000,
    bodyTimeout: 30_000,
  })
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`Не удалось загрузить манифест (${res.statusCode}) с ${manifestUrl}`)
  }
  const manifest = (await res.body.json()) as DistributionManifest
  if (!manifest || !Array.isArray(manifest.files) || !manifest.packVersion) {
    throw new Error('Некорректный формат manifest.json')
  }
  return manifest
}

function hashFileSha256(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex')))
    stream.on('error', rejectHash)
  })
}

async function runPool<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let index = 0
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const current = items[index]
      index += 1
      await worker(current)
    }
  })
  await Promise.all(runners)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

async function downloadFileVerified(
  url: string,
  destPath: string,
  expectedSha256: string,
  expectedSize: number,
  onBytes: (delta: number) => void,
): Promise<void> {
  const partPath = `${destPath}.part`
  const maxAttempts = 3

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    let attemptBytes = 0
    try {
      await mkdir(dirname(destPath), { recursive: true })
      const res = await request(url, {
        method: 'GET',
        headers: { 'user-agent': 'VelvetLauncher/1.0' },
        headersTimeout: 20_000,
        bodyTimeout: 60_000,
      })

      if (res.statusCode < 200 || res.statusCode >= 300) {
        await res.body.dump().catch(() => {})
        throw new Error(`HTTP ${res.statusCode}`)
      }

      const hash = createHash('sha256')
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          attemptBytes += chunk.length
          onBytes(chunk.length)
          hash.update(chunk)
          callback(null, chunk)
        },
      })

      await pipeline(res.body, meter, createWriteStream(partPath))

      if (expectedSize > 0 && attemptBytes !== expectedSize) {
        throw new Error(`Размер не совпадает (${attemptBytes} != ${expectedSize})`)
      }

      const actualSha = hash.digest('hex').toLowerCase()
      if (expectedSha256 && actualSha !== expectedSha256.toLowerCase()) {
        throw new Error(`SHA-256 не совпадает (${actualSha.slice(0, 8)} != ${expectedSha256.slice(0, 8)})`)
      }

      await rename(partPath, destPath)
      return
    } catch (err) {
      if (attemptBytes > 0) {
        onBytes(-attemptBytes)
      }
      await rm(partPath, { force: true }).catch(() => {})
      if (attempt === maxAttempts) {
        const msg = err instanceof Error ? err.message : String(err)
        throw new Error(`${url}: ${msg}`)
      }
      await sleep(attempt * 1000)
    }
  }
}
function resolveDownloadUrl(manifestUrl: string, fileUrl: string): string {
  try {
    return new URL(fileUrl, manifestUrl).toString()
  } catch {
    return fileUrl
  }
}

async function listFilesRecursively(dirPath: string): Promise<string[]> {
  if (!existsSync(dirPath)) return []
  const entries = await readdir(dirPath, { withFileTypes: true })
  const results: string[] = []
  for (const entry of entries) {
    const full = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      results.push(...(await listFilesRecursively(full)))
    } else if (entry.isFile()) {
      results.push(full)
    }
  }
  return results
}

async function removeEmptyDirs(dirPath: string): Promise<void> {
  if (!existsSync(dirPath)) return
  const entries = await readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.isDirectory()) {
      await removeEmptyDirs(join(dirPath, entry.name))
    }
  }
  const remaining = await readdir(dirPath)
  if (remaining.length === 0) {
    await rm(dirPath, { recursive: true, force: true })
  }
}

function resolveOverlaySourcePath(): string | null {
  const candidates = [
    join(process.resourcesPath || '', OVERLAY_MOD_NAME),
    resolve(app.getAppPath(), 'resources', OVERLAY_MOD_NAME),
    resolve(__dirname, '../../resources', OVERLAY_MOD_NAME),
  ]
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

async function injectOverlayAndServersDat(
  gameDir: string,
  serverName: string,
  serverAddress: string,
): Promise<void> {
  // 1. Inject aitu_auth_client.jar if bundled in resources
  const overlaySrc = resolveOverlaySourcePath()
  if (overlaySrc) {
    const overlayDest = join(gameDir, 'mods', OVERLAY_MOD_NAME)
    await mkdir(dirname(overlayDest), { recursive: true })
    await copyFile(overlaySrc, overlayDest)
  }

  // 2. Write / update servers.dat with AITU Gaming server entry
  if (serverAddress.trim()) {
    const serversDatPath = join(gameDir, 'servers.dat')
    let existingServers: ServerDatEntry[] = []
    if (existsSync(serversDatPath)) {
      try {
        const raw = await readFile(serversDatPath)
        const parsed = deserializeSync(raw) as ServersDatRoot
        if (Array.isArray(parsed?.servers)) {
          existingServers = parsed.servers.filter((s) => s.ip !== serverAddress)
        }
      } catch {
        // Rewrite cleanly if corrupted
      }
    }

    const payload: ServersDatRoot = {
      servers: [
        {
          name: serverName || 'AITU Gaming',
          ip: serverAddress.trim(),
          acceptTextures: 1,
        },
        ...existingServers,
      ],
    }

    const nbtBytes = serializeSync(payload)
    await mkdir(gameDir, { recursive: true })
    await writeFile(serversDatPath, nbtBytes)
  }
}

/**
 * Performs SHA-256 diff verification, concurrent file download via @xmcl/file-transfer,
 * cleanup of unauthorized files in mods/ and kubejs/, and overlay/servers.dat injection.
 */
export async function syncModpack(
  gameDir: string,
  manifestUrl: string,
  serverName: string,
  serverAddress: string,
  onProgress: (payload: ProgressPayload) => void,
): Promise<DistributionManifest> {
  onProgress({
    stage: 'checking',
    message: 'Загрузка manifest.json...',
    percent: 2,
  })

  const manifest = await fetchRemoteManifest(manifestUrl)
  const totalFiles = manifest.files.length
  let checkedCount = 0
  const toDownload: ManifestFileEntry[] = []

  onProgress({
    stage: 'sync',
    message: `Проверка целостности файлов (0/${totalFiles})...`,
    percent: 5,
    completedFiles: 0,
    totalFiles,
  })

  await runPool(manifest.files, 16, async (entry) => {
    const destPath = join(gameDir, ...entry.path.split('/'))
    let valid = false
    try {
      const st = await stat(destPath)
      if (st.isFile() && st.size === entry.size) {
        const hash = await hashFileSha256(destPath)
        if (hash.toLowerCase() === entry.sha256.toLowerCase()) {
          valid = true
        }
      }
    } catch {
      valid = false
    }

    if (!valid) {
      toDownload.push(entry)
    }

    checkedCount += 1
    if (checkedCount % 25 === 0 || checkedCount === totalFiles) {
      const pct = Math.round((checkedCount / Math.max(1, totalFiles)) * 25) + 5
      onProgress({
        stage: 'sync',
        message: `Проверка файлов (${checkedCount}/${totalFiles})...`,
        percent: pct,
        completedFiles: checkedCount,
        totalFiles,
      })
    }
  })

  if (toDownload.length > 0) {
    const totalBytes = toDownload.reduce((sum, f) => sum + f.size, 0)
    let downloadedFiles = 0

    await Promise.all(
      toDownload.map((entry) =>
        mkdir(dirname(join(gameDir, ...entry.path.split('/'))), { recursive: true }),
      ),
    )

    onProgress({
      stage: 'sync',
      message: `Загрузка ${toDownload.length} обновленных файлов...`,
      percent: 32,
      completedFiles: 0,
      totalFiles: toDownload.length,
      completedBytes: 0,
      totalBytes,
    })

    let downloadedBytes = 0
    const errors: string[] = []

    const progressTimer = setInterval(() => {
      const clampedBytes = Math.max(0, Math.min(totalBytes, downloadedBytes))
      const pct = totalBytes > 0 ? Math.min(85, 32 + Math.round((clampedBytes / totalBytes) * 53)) : 55
      onProgress({
        stage: 'sync',
        message: `Синхронизация сборки (${downloadedFiles}/${toDownload.length})...`,
        percent: pct,
        completedBytes: clampedBytes,
        totalBytes,
        completedFiles: downloadedFiles,
        totalFiles: toDownload.length,
      })
    }, 200)

    try {
      await runPool(toDownload, 12, async (entry) => {
        const destPath = join(gameDir, ...entry.path.split('/'))
        const url = resolveDownloadUrl(manifestUrl, entry.url)
        try {
          await downloadFileVerified(url, destPath, entry.sha256, entry.size, (delta) => {
            downloadedBytes += delta
          })
          downloadedFiles += 1
        } catch (err) {
          errors.push(err instanceof Error ? err.message : String(err))
        }
      })
    } finally {
      clearInterval(progressTimer)
    }

    if (errors.length > 0) {
      throw new Error(`Ошибка загрузки ${errors.length} файлов: ${errors[0]}`)
    }
  }

  // Cleanup extraneous files in mods/ and kubejs/
  onProgress({
    stage: 'cleanup',
    message: 'Очистка лишних файлов в mods/ и kubejs/...',
    percent: 88,
  })

  const allowedPaths = new Set(manifest.files.map((f) => f.path))
  allowedPaths.add(`mods/${OVERLAY_MOD_NAME}`)

  for (const guardedDir of ['mods', 'kubejs']) {
    const absGuarded = join(gameDir, guardedDir)
    const localFiles = await listFilesRecursively(absGuarded)
    for (const absFile of localFiles) {
      const relPosix = relative(gameDir, absFile).split(sep).join(posix.sep)
      if (!allowedPaths.has(relPosix)) {
        await rm(absFile, { force: true })
      }
    }
    await removeEmptyDirs(absGuarded)
  }

  // Inject overlay mod and servers.dat
  onProgress({
    stage: 'overlay',
    message: 'Настройка оверлея AITU Auth и списка серверов...',
    percent: 94,
  })

  await injectOverlayAndServersDat(gameDir, serverName, serverAddress)

  const newState: LocalPackState = {
    packVersion: manifest.packVersion,
    syncedAt: new Date().toISOString(),
  }
  await writeFile(join(gameDir, STATE_FILE), JSON.stringify(newState, null, 2), 'utf8')

  onProgress({
    stage: 'overlay',
    message: `Сборка ${manifest.packVersion} синхронизирована`,
    percent: 100,
  })

  return manifest
}
