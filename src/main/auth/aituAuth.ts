import { createHash } from 'crypto'
import { app, safeStorage } from 'electron'
import { mkdir, readFile, rm, writeFile } from 'fs/promises'
import { join } from 'path'
import { request } from 'undici'
import type { AuthAccount } from '../../shared/types'

const SESSION_FILE = 'aitu-session.enc'
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000

interface VerifyCodeResponse {
  session_token?: string
  token?: string
  telegram_id?: number | string
  id?: number | string
  telegram_tag?: string
  tag?: string
  minecraft_nickname?: string
  username?: string
  uuid?: string
  avatar_url?: string
}

function getSessionPath(): string {
  return join(app.getPath('userData'), SESSION_FILE)
}

function normalizeBaseUrl(authHubUrl: string): string {
  return authHubUrl.trim().replace(/\/+$/, '')
}

export function normalizeTelegramTag(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) {
    throw new Error('Укажите Telegram-тег (например, @username)')
  }
  return trimmed.startsWith('@') ? trimmed : `@${trimmed}`
}

function normalizeNickname(raw: string): string {
  const trimmed = raw.trim()
  return trimmed || 'Player'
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

function extractBackendError(statusCode: number, body: string): string {
  if (body && body.trim()) {
    try {
      const parsed = JSON.parse(body) as {
        detail?: unknown
        message?: unknown
        error?: unknown
      }
      if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
        return parsed.detail.trim()
      }
      if (typeof parsed.message === 'string' && parsed.message.trim()) {
        return parsed.message.trim()
      }
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        return parsed.error.trim()
      }
    } catch {
      // Non-JSON error body
    }
  }
  return `Server returned HTTP ${statusCode}`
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
    const parsed = JSON.parse(json) as Partial<AuthAccount>
    if (!parsed.accessToken || !parsed.username) {
      return null
    }
    return {
      id: parsed.id ?? String(parsed.telegramId ?? parsed.username),
      username: parsed.username,
      uuid: parsed.uuid ?? deterministicUuid(parsed.username),
      telegramId: typeof parsed.telegramId === 'number' ? parsed.telegramId : 0,
      telegramTag: parsed.telegramTag ?? `@${parsed.username}`,
      accessToken: parsed.accessToken,
      refreshToken: parsed.refreshToken ?? '',
      expiresAt: parsed.expiresAt ?? Date.now() + SESSION_TTL_MS,
      avatarUrl: parsed.avatarUrl,
    }
  } catch {
    return null
  }
}

export async function clearAccount(): Promise<void> {
  await rm(getSessionPath(), { force: true })
}

export async function ensureValidSession(_authHubUrl: string): Promise<AuthAccount> {
  const account = await loadAccount()
  if (!account || !account.accessToken) {
    throw new Error('Требуется авторизация через Telegram (@aitu_gaming_bot)')
  }
  return account
}

/**
 * Step 1: Requests a Telegram OTP code via POST /api/auth/request-code.
 */
export async function requestAuthCode(
  authHubUrl: string,
  telegramTag: string,
  minecraftNickname: string,
): Promise<{ message: string }> {
  const formattedTag = normalizeTelegramTag(telegramTag)
  const cleanNick = normalizeNickname(minecraftNickname)
  const endpoint = `${normalizeBaseUrl(authHubUrl)}/api/auth/request-code`

  const res = await request(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegram_tag: formattedTag,
      minecraft_nickname: cleanNick,
    }),
  })

  const bodyText = await res.body.text()
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(extractBackendError(res.statusCode, bodyText))
  }

  return { message: `Код отправлен в Telegram для ${formattedTag}` }
}

/**
 * Step 2: Verifies the Telegram OTP code via POST /api/auth/verify and persists the session.
 */
export async function verifyAuthCode(
  authHubUrl: string,
  telegramTag: string,
  code: string,
  minecraftNickname: string,
): Promise<AuthAccount> {
  const formattedTag = normalizeTelegramTag(telegramTag)
  const cleanPin = code.trim()
  if (!cleanPin) {
    throw new Error('Введите код подтверждения из Telegram')
  }
  const cleanNick = normalizeNickname(minecraftNickname)
  const endpoint = `${normalizeBaseUrl(authHubUrl)}/api/auth/verify`

  const res = await request(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      telegram_tag: formattedTag,
      tag: formattedTag,
      pin: cleanPin,
      minecraft_nickname: cleanNick,
      mc_nick: cleanNick,
    }),
  })

  const bodyText = await res.body.text()
  if (res.statusCode < 200 || res.statusCode >= 300) {
    throw new Error(extractBackendError(res.statusCode, bodyText))
  }

  let payload: VerifyCodeResponse
  try {
    payload = JSON.parse(bodyText) as VerifyCodeResponse
  } catch {
    throw new Error('Сервер авторизации вернул некорректный JSON')
  }

  const sessionToken = (payload.session_token ?? payload.token ?? '').trim()
  if (!sessionToken) {
    throw new Error('Сервер не вернул session_token')
  }

  const rawTgId = payload.telegram_id ?? payload.id
  const parsedTgId = typeof rawTgId === 'number' ? rawTgId : Number(rawTgId)
  const telegramId = Number.isFinite(parsedTgId) && parsedTgId !== 0 ? parsedTgId : 0

  const returnedTag = normalizeTelegramTag(payload.telegram_tag ?? payload.tag ?? formattedTag)
  const username = (payload.minecraft_nickname ?? payload.username ?? cleanNick).trim() || cleanNick

  const account: AuthAccount = {
    id: telegramId ? String(telegramId) : returnedTag,
    username,
    uuid: payload.uuid ?? deterministicUuid(username),
    telegramId,
    telegramTag: returnedTag,
    accessToken: sessionToken,
    refreshToken: '',
    expiresAt: Date.now() + SESSION_TTL_MS,
    avatarUrl: payload.avatar_url,
  }

  await saveAccount(account)
  return account
}

/**
 * Writes <gameDir>/config/aitu_session.json in the exact format expected by
 * aitu_auth_client's SessionManager (SessionData).
 */
export async function writeMinecraftSessionFile(
  gameDir: string,
  account: AuthAccount,
): Promise<void> {
  const configDir = join(gameDir, 'config')
  await mkdir(configDir, { recursive: true })

  const sessionPayload = {
    session_token: account.accessToken,
    cached_nickname: account.username,
    telegram_id: account.telegramId,
    telegram_tag: account.telegramTag,
  }

  await writeFile(
    join(configDir, 'aitu_session.json'),
    JSON.stringify(sessionPayload, null, 2),
    'utf8',
  )
}
