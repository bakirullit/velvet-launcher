import { spawn, type ChildProcess } from 'child_process'
import { build } from 'esbuild'
import { resolve } from 'path'
import { createServer } from 'vite'

const root = resolve(__dirname, '..')

async function startDev(): Promise<void> {
  const viteServer = await createServer({
    configFile: resolve(root, 'vite.config.ts'),
  })
  await viteServer.listen()
  const url = viteServer.resolvedUrls?.local[0] ?? 'http://localhost:5173'
  console.log(`[dev] Vite renderer running at ${url}`)

  await Promise.all([
    build({
      entryPoints: [resolve(root, 'src/main/index.ts')],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'cjs',
      outfile: resolve(root, 'dist-electron/main.js'),
      external: ['electron'],
      alias: {
        '@xmcl/unzip': resolve(root, 'node_modules/@xmcl/unzip/dist/index.js'),
        '@xmcl/nbt': resolve(root, 'node_modules/@xmcl/nbt/dist/index.js'),
      },
      sourcemap: true,
    }),
    build({
      entryPoints: [resolve(root, 'src/preload/index.ts')],
      bundle: true,
      platform: 'node',
      target: 'node20',
      format: 'cjs',
      outfile: resolve(root, 'dist-electron/preload.js'),
      external: ['electron'],
      alias: {
        '@xmcl/unzip': resolve(root, 'node_modules/@xmcl/unzip/dist/index.js'),
        '@xmcl/nbt': resolve(root, 'node_modules/@xmcl/nbt/dist/index.js'),
      },
      sourcemap: true,
    }),
  ])

  const electronBin = process.platform === 'win32'
    ? resolve(root, 'node_modules/.bin/electron.cmd')
    : resolve(root, 'node_modules/.bin/electron')

  const child: ChildProcess = spawn(electronBin, [resolve(root, 'dist-electron/main.js')], {
    stdio: 'inherit',
    env: {
      ...process.env,
      VITE_DEV_SERVER_URL: url,
    },
  })

  child.on('exit', async (code) => {
    await viteServer.close()
    process.exit(code ?? 0)
  })
}

startDev().catch((err) => {
  console.error(err)
  process.exit(1)
})
