import { createHash, randomBytes } from 'crypto'
import { app, safeStorage, shell } from 'electron'
import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { createServer, type IncomingMessage, type ServerResponse } from 'http'
import { join } from 'path'
import { request } from 'undici'
import type { AuthAccount } from '../../shared/types'

const SESSION_FILE = 'aitu-session.enc'
const CLIENT_ID = 'velvet-launcher'
const TOKEN_REFRESH_MARGIN_MS = 60_000

interface TokenResponse {
  access_token: string
  refresh_token?: string
  expires_in?: number
  user?: {
    id?: string
    username: string
    uuid?: string
    avatar_url?: string
  }
}

function getSessionPath(): string {
  return join(app.getPath('userData'), SESSION_FILE)
}

/**
 * Deterministic UUID v3 compatible with Minecraft offline/custom auth UUIDs
 * when the hub does not explicitly provide a UUID.
 */
export function deterministicUuid(username: string): string {
  const hash = createHash('md5').update(`OfflinePlayer:${username}`, 'utf8').digest()
  hash[6] = (hash[6] & 0x0f) | 0x30
  hash[8] = (hash[8] & 0x3f) | 0x80
  const hex = hash.toString('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`
}

function base64Url(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function renderCallbackHtml(success: boolean, message: string): string {
  const color = success ? '#FF6B00' : '#EF4444'
  const title = success ? 'Авторизация успешна' : 'Ошибка авторизации'
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <title>Velvet Launcher — ${title}</title>
  <style>
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      background: #0D0D0F;
      color: #F4F4F6;
      font-family: ui-sans-serif, system-ui, -apple-system, sans-serif;
    }
    .card {
      background: #16161A;
      border: 1px solid #26262E;
      border-radius: 12px;
      padding: 32px 40px;
      max-width: 420px;
      text-align: center;
    }
    .badge {
      display: inline-block;
      padding: 4px 10px;
      border-radius: 999px;
      font-size: 12px;
      font-weight: 600;
      letter-spacing: 0.06em;
      text-transform: uppercase;
      background: ${color}22;
      color: ${color};
      margin-bottom: 14px;
    }
    h1 { font-size: 20px; margin: 0 0 8px; }
    p { font-size: 14px; color: #9CA3AF; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">AITU Gaming Hub</div>
    <h1>${title}</h1>
    <p>${message}</p>
  </div>
</body>
</html>`
}

export async function saveAccount(account: AuthAccount): Promise<void> {
  await mkdir(app.getPath('userData'), { recursive: true })
  const serialized = JSON.stringify(account)
  if (safeStorage.isEncryptionAvailable()) {
    const encrypted = safeStorage.encryptString(serialized)
    await writeFile(
      getSessionPath(),
      JSON.stringify({ encrypted: true, data: encrypted.toString('base64') }),
      'utf8',
    )
    return
  }

  await writeFile(
    getSessionPath(),
    JSON.stringify({ encrypted: false, data: Buffer.from(serialized, 'utf8').toString('base64') }),
    'utf8',
  )
}

export async function loadAccount(): Promise<AuthAccount | null> {
  try {
    const raw = await readFile(getSessionPath(), 'utf8')
    const wrapper = JSON.parse(raw) as { encrypted: boolean; data: string }
    const buf = Buffer.from(wrapper.data, 'base64')
    const json = wrapper.encrypted
      ? safeStorage.decryptString(buf)
      : buf.toString('utf8')
    return JSON.parse(json) as AuthAccount
  } catch {
    return null
  }
}

export async function clearAccount(): Promise<void> {
  await rm(getSessionPath(), { force: true })
}

async function exchangeCodeForToken(
  authHubUrl: string,
  code: string,
  redirectUri: string,
  codeVerifier: string,
): Promise<AuthAccount> {
  const tokenEndpoint = `${authHubUrl.replace(/\/+$/, '')}/oauth/token`
  const res = await request(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: CLIENT_ID,
      code,
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
    }),
  })

  if (res.statusCode < 200 || res.statusCode >= 300) {
    const errText = await res.body.text()
    throw new Error(`Token exchange failed (${res.statusCode}): ${errText}`)
  }

  const payload = (await res.body.json()) as TokenResponse
  const username = payload.user?.username
  if (!username || !payload.access_token) {
    throw new Error('Invalid token response from AITU Gaming Hub')
  }

  return {
    id: payload.user?.id ?? username,
    username,
    uuid: payload.user?.uuid ?? deterministicUuid(username),
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token ?? '',
    expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000,
    avatarUrl: payload.user?.avatar_url,
  }
}

async function fetchProfileWithToken(authHubUrl: string, accessToken: string): Promise<AuthAccount> {
  const meEndpoint = `${authHubUrl.replace(/\/+$/, '')}/api/v1/users/me`
  const res = await request(meEndpoint, {
    method: 'GET',
    headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
  })
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(`Failed to fetch AITU user profile (${res.statusCode})`)
  }
  const user = (await res.body.json()) as {
    id?: string
    username: string
    uuid?: string
    avatar_url?: string
  }
  return {
    id: user.id ?? user.username,
    username: user.username,
    uuid: user.uuid ?? deterministicUuid(user.username),
    accessToken,
    refreshToken: '',
    expiresAt: Date.now() + 3600 * 1000,
    avatarUrl: user.avatar_url,
  }
}

export async function refreshAccountToken(
  authHubUrl: string,
  account: AuthAccount,
): Promise<AuthAccount> {
  if (!account.refreshToken) {
    return account
  }
  const tokenEndpoint = `${authHubUrl.replace(/\/+$/, '')}/oauth/token`
  const res = await request(tokenEndpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: account.refreshToken,
    }),
  })

  if (res.statusCode < 200 || res.statusCode >= 300) {
    const body = await res.body.text()
    throw new Error(`Token refresh failed (${res.statusCode}): ${body}`)
  }

  const payload = (await res.body.json()) as TokenResponse
  const updated: AuthAccount = {
    ...account,
    accessToken: payload.access_token || account.accessToken,
    refreshToken: payload.refresh_token || account.refreshToken,
    expiresAt: Date.now() + (payload.expires_in ?? 3600) * 1000,
    username: payload.user?.username ?? account.username,
    uuid: payload.user?.uuid ?? account.uuid,
    avatarUrl: payload.user?.avatar_url ?? account.avatarUrl,
  }
  await saveAccount(updated)
  return updated
}

export async function ensureValidSession(authHubUrl: string): Promise<AuthAccount> {
  const account = await loadAccount()
  if (!account) {
    throw new Error('Требуется авторизация через AITU Gaming Hub')
  }
  if (Date.now() + TOKEN_REFRESH_MARGIN_MS >= account.expiresAt) {
    if (!account.refreshToken) {
      throw new Error('Сессия истекла. Пожалуйста, войдите заново через AITU Gaming Hub')
    }
    return refreshAccountToken(authHubUrl, account)
  }
  return account
}

/**
 * Starts a temporary localhost HTTP callback server on 127.0.0.1:<ephemeral_port>/callback
 * and opens the AITU Gaming Hub OAuth/SSO page in the user's default browser.
 */
export function loginWithAituHub(authHubUrl: string, timeoutMs = 180_000): Promise<AuthAccount> {
  const state = base64Url(randomBytes(24))
  const codeVerifier = base64Url(randomBytes(32))
  const codeChallenge = base64Url(createHash('sha256').update(codeVerifier).digest())

  return new Promise((resolveLogin, rejectLogin) => {
    let settled = false
    const server = createServer()

    const cleanup = () => {
      clearTimeout(timer)
      server.close()
    }

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        cleanup()
        rejectLogin(new Error('Время ожидания авторизации истекло'))
      }
    }, timeoutMs)

    server.on('request', async (req: IncomingMessage, res: ServerResponse) => {
      if (!req.url) {
        res.writeHead(400)
        res.end('Bad Request')
        return
      }
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      const parsedUrl = new URL(req.url, `http://127.0.0.1:${port}`)

      if (parsedUrl.pathname !== '/callback') {
        res.writeHead(404)
        res.end('Not Found')
        return
      }

      const errorParam = parsedUrl.searchParams.get('error')
      const returnedState = parsedUrl.searchParams.get('state')
      const code = parsedUrl.searchParams.get('code')
      const directToken = parsedUrl.searchParams.get('access_token')
      const directRefresh = parsedUrl.searchParams.get('refresh_token') ?? ''
      const directUsername = parsedUrl.searchParams.get('username')

      if (errorParam) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
        res.end(renderCallbackHtml(false, `Сервер вернул ошибку: ${errorParam}`))
        if (!settled) {
          settled = true
          cleanup()
          rejectLogin(new Error(`OAuth error: ${errorParam}`))
        }
        return
      }

      if (returnedState !== state) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' })
        res.end(renderCallbackHtml(false, 'Некорректный state-параметр (ошибка CSRF).'))
        if (!settled) {
          settled = true
          cleanup()
          rejectLogin(new Error('OAuth state mismatch'))
        }
        return
      }

      try {
        const redirectUri = `http://127.0.0.1:${port}/callback`
        let account: AuthAccount

        if (code) {
          account = await exchangeCodeForToken(authHubUrl, code, redirectUri, codeVerifier)
        } else if (directToken) {
          if (directUsername) {
            account = {
              id: directUsername,
              username: directUsername,
              uuid: parsedUrl.searchParams.get('uuid') ?? deterministicUuid(directUsername),
              accessToken: directToken,
              refreshToken: directRefresh,
              expiresAt: Date.now() + 3600 * 1000,
            }
          } else {
            account = await fetchProfileWithToken(authHubUrl, directToken)
            account.refreshToken = directRefresh
          }
        } else {
          throw new Error('Отсутствует authorization code или access_token')
        }

        await saveAccount(account)

        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
        res.end(renderCallbackHtml(true, `Добро пожаловать, ${account.username}! Окно можно закрыть.`))

        if (!settled) {
          settled = true
          cleanup()
          resolveLogin(account)
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        res.writeHead(500, { 'content-type': 'text/html; charset=utf-8' })
        res.end(renderCallbackHtml(false, msg))
        if (!settled) {
          settled = true
          cleanup()
          rejectLogin(err)
        }
      }
    })

    server.on('error', (err) => {
      if (!settled) {
        settled = true
        cleanup()
        rejectLogin(err)
      }
    })

    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        settled = true
        cleanup()
        rejectLogin(new Error('Failed to bind localhost callback server'))
        return
      }

      const redirectUri = `http://127.0.0.1:${address.port}/callback`
      const authorizeUrl = new URL(`${authHubUrl.replace(/\/+$/, '')}/oauth/authorize`)
      authorizeUrl.searchParams.set('client_id', CLIENT_ID)
      authorizeUrl.searchParams.set('redirect_uri', redirectUri)
      authorizeUrl.searchParams.set('response_type', 'code')
      authorizeUrl.searchParams.set('state', state)
      authorizeUrl.searchParams.set('code_challenge', codeChallenge)
      authorizeUrl.searchParams.set('code_challenge_method', 'S256')

      shell.openExternal(authorizeUrl.toString()).catch((err) => {
        if (!settled) {
          settled = true
          cleanup()
          rejectLogin(err)
        }
      })
    })
  })
}

