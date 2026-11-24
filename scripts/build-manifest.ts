import { createHash } from 'crypto'
import { createReadStream } from 'fs'
import { copyFile, mkdir, readdir, rm, stat, writeFile } from 'fs/promises'
import { dirname, join, posix, relative, resolve, sep } from 'path'
import type { DistributionManifest, ManifestFileEntry } from '../src/shared/types'

const INCLUDED_TOP_DIRS = [
  'mods',
  'config',
  'defaultconfigs',
  'kubejs',
  'blueprints',
  'moonlight-global-datapacks',
] as const

const EXCLUDED_NAMES = new Set([
  'saves',
  'logs',
  'crash-reports',
  'screenshots',
  'options.txt',
  'authlib-injector.log',
  '.DS_Store',
  'Thumbs.db',
  '.git',
  '.vscode',
])

interface CliOptions {
  sourceDir: string
  outDir: string
  packVersion: string
  minecraftVersion: string
  neoforgeVersion: string
  baseUrl: string
  copyFiles: boolean
}

function parseArgs(argv: string[]): CliOptions {
  const cwd = resolve(__dirname, '..')
  const options: CliOptions = {
    sourceDir: resolve(cwd, '..', 'modpack'),
    outDir: resolve(cwd, 'dist-pack'),
    packVersion: '1.0.0',
    minecraftVersion: '1.21.1',
    neoforgeVersion: '21.1.264',
    baseUrl: 'http://127.0.0.1:8080/files',
    copyFiles: true,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if (arg === '--source' && next) {
      options.sourceDir = resolve(next)
      i += 1
    } else if (arg === '--out' && next) {
      options.outDir = resolve(next)
      i += 1
    } else if (arg === '--version' && next) {
      options.packVersion = next
      i += 1
    } else if (arg === '--mc' && next) {
      options.minecraftVersion = next
      i += 1
    } else if (arg === '--neoforge' && next) {
      options.neoforgeVersion = next
      i += 1
    } else if (arg === '--base-url' && next) {
      options.baseUrl = next.replace(/\/+$/, '')
      i += 1
    } else if (arg === '--no-copy') {
      options.copyFiles = false
    }
  }

  return options
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

async function collectFiles(rootDir: string, dirPath: string, results: string[]): Promise<void> {
  const entries = await readdir(dirPath, { withFileTypes: true })
  for (const entry of entries) {
    if (EXCLUDED_NAMES.has(entry.name)) continue
    const fullPath = join(dirPath, entry.name)
    if (entry.isDirectory()) {
      await collectFiles(rootDir, fullPath, results)
    } else if (entry.isFile()) {
      results.push(fullPath)
    }
  }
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

function encodeUrlPath(relPosixPath: string): string {
  return relPosixPath
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/')
}

async function runPool<T>(items: T[], concurrency: number, worker: (item: T) => Promise<void>): Promise<void> {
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

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2))
  if (!(await exists(opts.sourceDir))) {
    throw new Error(`Source modpack directory not found: ${opts.sourceDir}`)
  }

  const discoveredFiles: string[] = []
  for (const topDir of INCLUDED_TOP_DIRS) {
    const absTop = join(opts.sourceDir, topDir)
    if (await exists(absTop)) {
      await collectFiles(opts.sourceDir, absTop, discoveredFiles)
    }
  }

  discoveredFiles.sort()
  console.log(`[build-manifest] Found ${discoveredFiles.length} files in ${opts.sourceDir}`)

  const filesDir = join(opts.outDir, 'files')
  if (opts.copyFiles) {
    await rm(filesDir, { recursive: true, force: true })
    await mkdir(filesDir, { recursive: true })
  } else {
    await mkdir(opts.outDir, { recursive: true })
  }

  const manifestEntries: ManifestFileEntry[] = []

  await runPool(discoveredFiles, 16, async (absPath) => {
    const relNative = relative(opts.sourceDir, absPath)
    const relPosix = relNative.split(sep).join(posix.sep)
    const [fileStat, sha256] = await Promise.all([stat(absPath), hashFileSha256(absPath)])

    if (opts.copyFiles) {
      const destPath = join(filesDir, relNative)
      await mkdir(dirname(destPath), { recursive: true })
      await copyFile(absPath, destPath)
    }

    manifestEntries.push({
      path: relPosix,
      sha256,
      size: fileStat.size,
      url: `${opts.baseUrl}/${encodeUrlPath(relPosix)}`,
    })
  })

  manifestEntries.sort((a, b) => a.path.localeCompare(b.path))

  const manifest: DistributionManifest = {
    packVersion: opts.packVersion,
    minecraftVersion: opts.minecraftVersion,
    neoforgeVersion: opts.neoforgeVersion,
    generatedAt: new Date().toISOString(),
    files: manifestEntries,
  }

  const manifestPath = join(opts.outDir, 'manifest.json')
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), 'utf8')

  const totalBytes = manifestEntries.reduce((acc, item) => acc + item.size, 0)
  const totalMb = (totalBytes / (1024 * 1024)).toFixed(2)
  console.log(
    `[build-manifest] Wrote ${manifestPath} (${manifestEntries.length} files, ${totalMb} MiB, version ${opts.packVersion})`,
  )
}

main().catch((err) => {
  console.error('[build-manifest] Failed:', err)
  process.exit(1)
})

