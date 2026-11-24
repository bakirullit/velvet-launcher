import { MinecraftFolder, Version } from '@xmcl/core'
import {
  createDefaultNodeInstallRuntime,
  createModernForgeInstallWorkflow,
  diagnoseInstallation,
  executeInstallManifest,
  executeInstallWorkflow,
  getVersionList,
  resolveAssetObjectInstallFiles,
  resolveAssetMetadataInstallManifest,
  resolveLibraryInstallFiles,
  resolveMinecraftJarInstallFile,
  resolveMinecraftVersionJsonInstallFile,
  resolveNeoForgedInstallerFile,
  type InstallFile,
} from '@xmcl/installer'
import type { ProgressPayload } from '../../shared/types'

export const MINECRAFT_VERSION = '1.21.1'
export const NEOFORGE_VERSION = '21.1.264'
export const EXPECTED_NEOFORGE_ID = `neoforge-${NEOFORGE_VERSION}`

async function findInstalledNeoForgeId(folder: MinecraftFolder): Promise<string | null> {
  const candidates = [
    EXPECTED_NEOFORGE_ID,
    `${MINECRAFT_VERSION}-neoforge-${NEOFORGE_VERSION}`,
  ]
  for (const id of candidates) {
    try {
      await Version.parse(folder, id)
      return id
    } catch {
      // Try next candidate
    }
  }
  return null
}

/**
 * Ensures Minecraft 1.21.1 and NeoForge 21.1.264 are installed and valid in `gameDir`.
 * Returns the resolved NeoForge version ID ready for `@xmcl/core` `launch()`.
 */
export async function ensureMinecraftAndNeoForge(
  gameDir: string,
  javaPath: string,
  onProgress: (payload: ProgressPayload) => void,
): Promise<string> {
  const folder = MinecraftFolder.from(gameDir)
  const runtime = createDefaultNodeInstallRuntime({
    maxConcurrency: 16,
  })

  // 1. Check if already installed & healthy
  const existingId = await findInstalledNeoForgeId(folder)
  if (existingId) {
    onProgress({
      stage: 'minecraft',
      message: `Проверка установки Minecraft ${MINECRAFT_VERSION} + NeoForge ${NEOFORGE_VERSION}...`,
      percent: 10,
    })
    const resolved = await Version.parse(folder, existingId)
    const issue = await diagnoseInstallation(resolved)
    if (!issue) {
      return existingId
    }
  }

  // 2. Install / repair vanilla Minecraft 1.21.1
  onProgress({
    stage: 'minecraft',
    message: `Загрузка метаданных Minecraft ${MINECRAFT_VERSION}...`,
    percent: 15,
  })

  const versionList = await getVersionList()
  const mcMeta = versionList.versions.find((v) => v.id === MINECRAFT_VERSION)
  if (!mcMeta) {
    throw new Error(`Minecraft ${MINECRAFT_VERSION} not found in Mojang version manifest`)
  }

  await executeInstallManifest(
    {
      schemaVersion: 1,
      tasks: [
        {
          id: 'mc-version-json',
          type: 'files',
          files: [resolveMinecraftVersionJsonInstallFile(mcMeta, folder)],
        },
      ],
    },
    runtime,
  )

  const vanillaResolved = await Version.parse(folder, MINECRAFT_VERSION)
  const mcJar = resolveMinecraftJarInstallFile(vanillaResolved, { side: 'client' })
  const mcLibraries = resolveLibraryInstallFiles(vanillaResolved.libraries, folder, {})

  const coreFiles: InstallFile[] = [...mcLibraries]
  if (mcJar) coreFiles.unshift(mcJar)

  onProgress({
    stage: 'minecraft',
    message: `Установка Minecraft ${MINECRAFT_VERSION} и библиотек (${coreFiles.length} файлов)...`,
    percent: 30,
  })

  await executeInstallManifest(
    {
      schemaVersion: 1,
      tasks: [{ id: 'mc-core-files', type: 'files', files: coreFiles }],
    },
    runtime,
  )

  onProgress({
    stage: 'minecraft',
    message: `Загрузка ресурсов (assets) Minecraft ${MINECRAFT_VERSION}...`,
    percent: 50,
  })

  const assetIndexManifest = resolveAssetMetadataInstallManifest(vanillaResolved, folder)
  if (assetIndexManifest.tasks.length > 0) {
    await executeInstallManifest(assetIndexManifest, runtime)
  }

  const assetFiles = await resolveAssetObjectInstallFiles(vanillaResolved, folder)
  if (assetFiles.length > 0) {
    await executeInstallManifest(
      {
        schemaVersion: 1,
        tasks: [{ id: 'mc-assets', type: 'files', files: assetFiles }],
      },
      runtime,
    )
  }

  // 3. Install NeoForge 21.1.264
  onProgress({
    stage: 'neoforge',
    message: `Установка NeoForge ${NEOFORGE_VERSION}...`,
    percent: 70,
  })

  const { file: installerFile } = await resolveNeoForgedInstallerFile(
    'neoforge',
    NEOFORGE_VERSION,
    folder,
    {},
  )

  const workflow = createModernForgeInstallWorkflow({
    id: `neoforge:${NEOFORGE_VERSION}`,
    minecraft: folder,
    minecraftVersion: MINECRAFT_VERSION,
    installer: installerFile,
    artifactVersion: NEOFORGE_VERSION,
    java: javaPath,
    installOptions: {
      java: javaPath,
      side: 'client',
      inheritsFrom: MINECRAFT_VERSION,
    },
    side: 'client',
  })

  const result = await executeInstallWorkflow(workflow, runtime)

  onProgress({
    stage: 'neoforge',
    message: `NeoForge ${NEOFORGE_VERSION} установлен`,
    percent: 100,
  })

  const installedId = result.version || (await findInstalledNeoForgeId(folder))
  if (!installedId) {
    throw new Error(`NeoForge ${NEOFORGE_VERSION} installed but version JSON could not be resolved`)
  }
  return installedId
}
