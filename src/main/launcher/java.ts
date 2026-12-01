import { download, ProgressTrackerSingle } from '@xmcl/file-transfer'
import { open, openEntryReadStream, walkEntriesGenerator } from '@xmcl/unzip'
import { execFile } from 'child_process'
import { createHash } from 'crypto'
import { chmod, mkdir, readdir, rename, rm, stat } from 'fs/promises'
import { createReadStream, createWriteStream, existsSync } from 'fs'
import { dirname, join } from 'path'
import { pipeline } from 'stream/promises'
import * as tar from 'tar'
import { request } from 'undici'
import { promisify } from 'util'
import type { ProgressPayload } from '../../shared/types'

const execFileAsync = promisify(execFile)

interface AdoptiumReleaseAsset {
  binary?: {
    package?: {
      link: string
      name: string
      checksum?: string
      size?: number
    }
  }
}

function getJavaExecutableName(): string {
  return process.platform === 'win32' ? 'java.exe' : 'java'
}

export function getRuntimeJavaDir(baseDir: string): string {
  return join(baseDir, 'runtime', 'java-21')
}

export function getRuntimeJavaExe(baseDir: string): string {
  return join(getRuntimeJavaDir(baseDir), 'bin', getJavaExecutableName())
}

async function isExecutableValidJava21(javaExe: string): Promise<boolean> {
  try {
    await stat(javaExe)
    const { stderr, stdout } = await execFileAsync(javaExe, ['-version'], { timeout: 10_000 })
    const output = `${stderr}\n${stdout}`
    return /version\s+"21(\.|")/.test(output)
  } catch {
    return false
  }
}

function mapAdoptiumOs(): string {
  switch (process.platform) {
    case 'win32':
      return 'windows'
    case 'darwin':
      return 'mac'
    default:
      return 'linux'
  }
}

function mapAdoptiumArch(): string {
  switch (process.arch) {
    case 'arm64':
      return 'aarch64'
    case 'ia32':
      return 'x86'
    default:
      return 'x64'
  }
}

async function fetchAdoptiumJre21Info(): Promise<{
  url: string
  filename: string
  sha256?: string
  size?: number
}> {
  const os = mapAdoptiumOs()
  const arch = mapAdoptiumArch()
  const apiUrl = `https://api.adoptium.net/v3/assets/latest/21/hotspot?os=${os}&architecture=${arch}&image_type=jre`
  const res = await request(apiUrl, {
    method: 'GET',
    headers: { accept: 'application/json', 'user-agent': 'VelvetLauncher/1.0' },
  })
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`Adoptium API error: HTTP ${res.statusCode}`)
  }
  const list = (await res.body.json()) as AdoptiumReleaseAsset[]
  const pkg = list[0]?.binary?.package
  if (!pkg?.link || !pkg.name) {
    throw new Error(`Adoptium JRE 21 package not found for ${os}/${arch}`)
  }
  return {
    url: pkg.link,
    filename: pkg.name,
    sha256: pkg.checksum,
    size: pkg.size,
  }
}

async function sha256File(filePath: string): Promise<string> {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256')
    const stream = createReadStream(filePath)
    stream.on('data', (chunk) => hash.update(chunk))
    stream.on('end', () => resolveHash(hash.digest('hex')))
    stream.on('error', rejectHash)
  })
}

async function extractZipStripTop(archivePath: string, targetDir: string): Promise<void> {
  const zipFile = await open(archivePath)
  try {
    for await (const entry of walkEntriesGenerator(zipFile)) {
      const parts = entry.fileName.split('/').filter(Boolean)
      if (parts.length <= 1) continue
      const rel = join(...parts.slice(1))
      const outPath = join(targetDir, rel)
      if (entry.fileName.endsWith('/')) {
        await mkdir(outPath, { recursive: true })
      } else {
        await mkdir(dirname(outPath), { recursive: true })
        const readStream = await openEntryReadStream(zipFile, entry)
        await pipeline(readStream, createWriteStream(outPath))
      }
    }
  } finally {
    zipFile.close()
  }
}

async function markBinExecutable(javaDir: string): Promise<void> {
  if (process.platform === 'win32') return
  const binDir = join(javaDir, 'bin')
  try {
    const entries = await readdir(binDir)
    await Promise.all(entries.map((name) => chmod(join(binDir, name), 0o755)))
  } catch {
    // Ignore if binDir missing
  }
}

/**
 * Ensures Adoptium Temurin JRE 21 is present in `<baseDir>/runtime/java-21`.
 * Returns the full path to the `java` executable.
 */
export async function ensureJava21(
  baseDir: string,
  onProgress: (payload: ProgressPayload) => void,
): Promise<string> {
  const javaDir = getRuntimeJavaDir(baseDir)
  const javaExe = getRuntimeJavaExe(baseDir)

  if (await isExecutableValidJava21(javaExe)) {
    return javaExe
  }

  onProgress({
    stage: 'java',
    message: 'Поиск Adoptium Temurin JRE 21...',
    percent: 2,
  })

  const info = await fetchAdoptiumJre21Info()
  const tmpDir = join(baseDir, 'runtime', '.tmp-java-21')
  const archivePath = join(tmpDir, info.filename)
  const extractDir = join(tmpDir, 'extracted')

  await rm(tmpDir, { recursive: true, force: true })
  await mkdir(extractDir, { recursive: true })

  await download({
    url: info.url,
    destination: archivePath,
    expectedTotal: info.size,
    tracker: new ProgressTrackerSingle((accessor) => {
      const pct = accessor.total > 0
        ? Math.min(90, Math.round((accessor.progress / accessor.total) * 85) + 5)
        : -1
      onProgress({
        stage: 'java',
        message: 'Загрузка Java 21 (Adoptium Temurin)...',
        percent: pct,
        completedBytes: accessor.progress,
        totalBytes: accessor.total,
      })
    }),
  })

  if (info.sha256) {
    onProgress({
      stage: 'java',
      message: 'Проверка контрольной суммы Java 21...',
      percent: 92,
    })
    const actualHash = await sha256File(archivePath)
    if (actualHash.toLowerCase() !== info.sha256.toLowerCase()) {
      await rm(tmpDir, { recursive: true, force: true })
      throw new Error(`Java 21 SHA-256 mismatch: expected ${info.sha256}, got ${actualHash}`)
    }
  }

  onProgress({
    stage: 'java',
    message: 'Распаковка Java 21...',
    percent: 95,
  })

  if (info.filename.endsWith('.zip')) {
    await extractZipStripTop(archivePath, extractDir)
  } else {
    await tar.x({
      file: archivePath,
      cwd: extractDir,
      strip: 1,
    })
  }

  const macHomeDir = join(extractDir, 'Contents', 'Home')
  const sourceJavaDir = existsSync(join(macHomeDir, 'bin', getJavaExecutableName()))
    ? macHomeDir
    : extractDir

  await rm(javaDir, { recursive: true, force: true })
  await mkdir(dirname(javaDir), { recursive: true })
  await rename(sourceJavaDir, javaDir)
  await markBinExecutable(javaDir)
  await rm(tmpDir, { recursive: true, force: true })

  if (!(await isExecutableValidJava21(javaExe))) {
    throw new Error(`Java 21 binary not valid after extraction: ${javaExe}`)
  }

  onProgress({
    stage: 'java',
    message: 'Java 21 готова',
    percent: 100,
  })

  return javaExe
}
