<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from 'vue'
import type {
  GameExitInfo,
  LauncherSettings,
  LauncherStatusSnapshot,
  ProgressPayload,
} from '../shared/types'
import ToastContainer, { type ToastItem } from './components/ToastContainer.vue'

type TabId = 'home' | 'account' | 'settings' | 'logs'

const SUPPORT_URL = 'https://t.me/aitu_gaming'
const RAM_PRESETS = [4, 6, 8, 10, 12, 16] as const

const status = ref<LauncherStatusSnapshot | null>(null)
const progress = ref<ProgressPayload>({
  stage: 'idle',
  message: 'Готов к запуску',
  percent: 0,
})
const logs = ref<string[]>([])
const logsTerminalRef = ref<HTMLPreElement | null>(null)
const activeTab = ref<TabId>('home')
const authBusy = ref(false)
const otpStep = ref<1 | 2>(1)
const telegramTagInput = ref('')
const minecraftNickInput = ref('')
const otpCodeInput = ref('')
const authError = ref<string | null>(null)
const crashAlert = ref<GameExitInfo | null>(null)
const toasts = ref<ToastItem[]>([])
let nextToastId = 1

const settingsForm = reactive<LauncherSettings>({
  memoryGb: 8,
  manifestUrl: 'https://cdn.y-not-devs.com/manifest.json',
  serverAddress: 'mc.y-not-devs.com',
  serverName: 'AITU Gaming — NorthGrid',
  authHubUrl: 'https://aitu-gaming-hub.y-not-devs.com',
  gameDir: '',
  javaArgsExtra: '',
  minimizeOnLaunch: true,
  autoConnectServer: false,
})

const unsubscribers: Array<() => void> = []

function pushToast(message: string, type: ToastItem['type'] = 'info'): void {
  const id = nextToastId
  nextToastId += 1
  toasts.value.push({ id, type, message })
  setTimeout(() => dismissToast(id), 3500)
}

function dismissToast(id: number): void {
  toasts.value = toasts.value.filter((t) => t.id !== id)
}

function syncSettingsForm(snap: LauncherStatusSnapshot): void {
  Object.assign(settingsForm, snap.settings)
}

const recommendedMemoryGb = computed(() => {
  const total = status.value?.totalSystemMemoryGb ?? 16
  if (total >= 24) return 10
  if (total >= 16) return 8
  if (total >= 12) return 6
  return 4
})

const primaryButtonLabel = computed(() => {
  if (!status.value) return 'Загрузка...'
  switch (status.value.primaryState) {
    case 'needs_install':
      return 'Установить'
    case 'needs_update':
      return 'Обновить'
    case 'working':
      return progress.value.stage === 'java'
        ? 'Загрузка Java 21...'
        : progress.value.stage === 'neoforge'
          ? 'Установка NeoForge...'
          : 'Синхронизация...'
    case 'running':
      return 'Игра запущена'
    case 'ready':
    default:
      return 'Играть'
  }
})

const isPrimaryDisabled = computed(() => {
  if (!status.value) return true
  if (status.value.primaryState === 'working' || status.value.primaryState === 'running') {
    return true
  }
  if (status.value.primaryState === 'ready' && !status.value.account) {
    return true
  }
  return false
})

const formattedBytes = computed(() => {
  const done = progress.value.completedBytes ?? 0
  const total = progress.value.totalBytes ?? 0
  if (!total) return ''
  const toMb = (b: number) => (b / (1024 * 1024)).toFixed(1)
  return `${toMb(done)} / ${toMb(total)} MiB`
})

const formattedExpiresAt = computed(() => {
  const exp = status.value?.account?.expiresAt
  if (!exp) return '—'
  return new Date(exp).toLocaleString('ru-RU')
})

async function handlePrimaryAction(): Promise<void> {
  crashAlert.value = null
  status.value = await window.velvet.primaryAction()
  if (status.value.lastError) {
    pushToast(status.value.lastError, 'error')
  }
}

function formatIpcError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err)
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/i, '').trim()
}

async function handleRequestCode(): Promise<void> {
  authBusy.value = true
  authError.value = null
  try {
    const res = await window.velvet.requestAuthCode(
      telegramTagInput.value,
      minecraftNickInput.value,
    )
    otpStep.value = 2
    pushToast(res.message, 'success')
  } catch (err) {
    const msg = formatIpcError(err) || 'Не удалось запросить код'
    authError.value = msg
    pushToast(msg, 'error')
  } finally {
    authBusy.value = false
  }
}

async function handleVerifyCode(): Promise<void> {
  authBusy.value = true
  authError.value = null
  try {
    status.value = await window.velvet.verifyAuthCode(
      telegramTagInput.value,
      otpCodeInput.value,
      minecraftNickInput.value,
    )
    if (status.value.account) {
      otpCodeInput.value = ''
      otpStep.value = 1
      pushToast(`Вход выполнен: ${status.value.account.username}`, 'success')
    }
  } catch (err) {
    const msg = formatIpcError(err) || 'Неверный код подтверждения'
    authError.value = msg
    pushToast(msg, 'error')
  } finally {
    authBusy.value = false
  }
}

async function handleLogout(): Promise<void> {
  status.value = await window.velvet.logout()
  otpStep.value = 1
  otpCodeInput.value = ''
  authError.value = null
  pushToast('Вы вышли из аккаунта', 'info')
}

async function handleCheckUpdates(): Promise<void> {
  status.value = await window.velvet.checkUpdates()
  if (status.value.primaryState === 'needs_update') {
    pushToast(`Доступно обновление: ${status.value.remotePackVersion}`, 'info')
  } else if (status.value.lastError) {
    pushToast(status.value.lastError, 'error')
  } else {
    pushToast('Установлена актуальная версия сборки', 'success')
  }
}

async function savePartialSettings(partial: Partial<LauncherSettings>, toastMsg?: string): Promise<void> {
  status.value = await window.velvet.saveSettings(partial)
  syncSettingsForm(status.value)
  if (toastMsg) pushToast(toastMsg, 'success')
}

async function selectMemoryGb(gb: number): Promise<void> {
  settingsForm.memoryGb = gb
  await savePartialSettings({ memoryGb: gb }, `Память установлена: ${gb} ГБ`)
}

async function toggleAutoConnect(): Promise<void> {
  const next = !settingsForm.autoConnectServer
  settingsForm.autoConnectServer = next
  await savePartialSettings(
    { autoConnectServer: next },
    next ? 'Автовход на сервер включён' : 'Автовход на сервер выключен',
  )
}

async function handleVerifyAndRepair(): Promise<void> {
  pushToast('Запущена проверка SHA-256 и восстановление файлов...', 'info')
  status.value = await window.velvet.verifyAndRepair()
  if (status.value.lastError) {
    pushToast(status.value.lastError, 'error')
  } else {
    pushToast('Файлы сборки проверены и восстановлены', 'success')
  }
}

async function handleChooseGameDir(): Promise<void> {
  const prev = settingsForm.gameDir
  status.value = await window.velvet.chooseGameDir()
  syncSettingsForm(status.value)
  if (status.value.lastError) {
    pushToast(status.value.lastError, 'error')
  } else if (status.value.settings.gameDir !== prev) {
    pushToast('Файлы и папка данных перенесены', 'success')
  }
}

async function handleOpenGameDir(): Promise<void> {
  try {
    await window.velvet.openGameDir()
  } catch (err) {
    pushToast(err instanceof Error ? err.message : 'Не удалось открыть папку', 'error')
  }
}

async function copyLogs(): Promise<void> {
  try {
    await navigator.clipboard.writeText(logs.value.join('\n'))
    pushToast('Логи скопированы в буфер обмена', 'success')
  } catch {
    pushToast('Не удалось скопировать логи', 'error')
  }
}

async function clearLogs(): Promise<void> {
  await window.velvet.clearLogs()
  logs.value = []
}

function scrollLogsToBottom(): void {
  void nextTick(() => {
    const el = logsTerminalRef.value
    if (el) {
      el.scrollTop = el.scrollHeight
    }
  })
}

watch(activeTab, (tab) => {
  if (tab === 'logs') {
    scrollLogsToBottom()
  }
})

function openSupport(): void {
  void window.velvet.openExternal(SUPPORT_URL)
}

function minimizeWindow(): void {
  void window.velvet.windowControl('minimize')
}

function closeWindow(): void {
  void window.velvet.windowControl('close')
}

onMounted(async () => {
  const [initial, initialLogs] = await Promise.all([
    window.velvet.getStatus(),
    window.velvet.getLogs(),
  ])
  status.value = initial
  logs.value = initialLogs
  syncSettingsForm(initial)

  unsubscribers.push(
    window.velvet.onStatus((snap) => {
      status.value = snap
    }),
    window.velvet.onProgress((p) => {
      progress.value = p
    }),
    window.velvet.onLog((line) => {
      logs.value.push(line)
      if (logs.value.length > 1000) {
        logs.value.splice(0, logs.value.length - 1000)
      }
      if (activeTab.value === 'logs') {
        scrollLogsToBottom()
      }
    }),
    window.velvet.onGameExit((info) => {
      if (info.code !== 0 && info.code !== null) {
        crashAlert.value = info
        pushToast(`Игра завершилась с кодом ${info.code}`, 'error')
      }
    }),
  )
})

onUnmounted(() => {
  unsubscribers.forEach((fn) => fn())
})
</script>

<template>
  <div class="app-layout">
    <ToastContainer :toasts="toasts" @dismiss="dismissToast" />

    <!-- Left Sidebar -->
    <aside class="sidebar">
      <div class="sidebar-header drag-region">
        <svg class="brand-logo" width="28" height="28" viewBox="0 0 28 28" fill="none">
          <rect x="1" y="1" width="26" height="26" rx="6" fill="#18181C" stroke="#26262B" />
          <path d="M7.5 8L14 20.5L20.5 8H17.3L14 14.8L10.7 8H7.5Z" fill="#FF6B00" />
          <path d="M12.2 8L14 11.6L15.8 8H12.2Z" fill="#FFFFFF" />
        </svg>
        <div class="brand-text">
          <span class="brand-name">Velvet</span>
          <span class="brand-sub mono">AITU GAMING</span>
        </div>
      </div>

      <nav class="sidebar-nav">
        <button
          class="menu-item"
          :class="{ active: activeTab === 'home' }"
          @click="activeTab = 'home'"
        >
          <span>Главная</span>
        </button>
        <button
          class="menu-item"
          :class="{ active: activeTab === 'account' }"
          @click="activeTab = 'account'"
        >
          <span>Аккаунт</span>
        </button>
        <button
          class="menu-item"
          :class="{ active: activeTab === 'settings' }"
          @click="activeTab = 'settings'"
        >
          <span>Настройки</span>
        </button>
        <button
          class="menu-item"
          :class="{ active: activeTab === 'logs' }"
          @click="activeTab = 'logs'"
        >
          <span>Логи</span>
          <span v-if="logs.length" class="menu-count mono">{{ logs.length }}</span>
        </button>
        <button class="menu-item external" @click="openSupport">
          <span>Поддержка ↗</span>
        </button>
      </nav>

      <div class="sidebar-footer">
        <div class="footer-nick">
          {{ status?.account ? status.account.username : 'Гость' }}
        </div>
        <div class="footer-tag mono">
          {{ status?.account ? `${status.account.telegramTag} · Активен` : 'Не авторизован' }}
        </div>
      </div>
    </aside>

    <!-- Main Content Area -->
    <div class="main-pane">
      <!-- Subtle Frameless Window Controls -->
      <div class="window-bar drag-region">
        <div class="window-actions no-drag">
          <button type="button" class="win-btn" title="Свернуть" @click.stop="minimizeWindow">─</button>
          <button type="button" class="win-btn close" title="Закрыть" @click.stop="closeWindow">✕</button>
        </div>
      </div>

      <main class="scroll-area">
        <!-- TAB: HOME -->
        <section v-if="activeTab === 'home'" class="column-container">
          <div class="page-head">
            <div class="kicker mono">NORTHGRID SEASON</div>
            <h1 class="page-title">Ascension of Ages</h1>
            <div class="badges-row mono">
              <span class="badge">MC {{ status?.minecraftVersion ?? '1.21.1' }}</span>
              <span class="badge">NeoForge {{ status?.neoforgeVersion ?? '21.1.264' }}</span>
              <span class="badge accent">
                Pack {{ status?.installedPackVersion ?? 'не уст.' }}
              </span>
            </div>
          </div>

          <div class="card server-card">
            <div class="server-info">
              <div class="server-title-row">
                <span class="online-dot" />
                <span class="server-name">{{ status?.settings.serverName }}</span>
              </div>
              <div class="server-addr mono">{{ status?.settings.serverAddress }}</div>
            </div>
            <button class="secondary-btn" @click="handleCheckUpdates">
              Проверить обновления
            </button>
          </div>

          <div class="card launch-card">
            <div class="progress-header">
              <span class="progress-label">{{ progress.message }}</span>
              <span class="progress-stats mono">
                <template v-if="progress.totalFiles">
                  {{ progress.completedFiles ?? 0 }}/{{ progress.totalFiles }} файлов ·
                </template>
                <template v-if="formattedBytes">{{ formattedBytes }} · </template>
                <template v-if="progress.percent >= 0">{{ progress.percent }}%</template>
                <template v-else>···</template>
              </span>
            </div>

            <div class="progress-track">
              <div
                class="progress-fill"
                :class="{ indeterminate: progress.percent < 0 }"
                :style="progress.percent >= 0 ? { width: `${progress.percent}%` } : undefined"
              />
            </div>

            <div v-if="status?.lastError || crashAlert" class="error-box">
              <div class="error-head mono">ОШИБКА</div>
              <div class="error-msg">
                {{ status?.lastError || `Процесс завершился с кодом ${crashAlert?.code}` }}
              </div>
            </div>

            <div class="launch-footer">
              <div class="launch-meta mono">
                RAM {{ status?.settings.memoryGb ?? 8 }} ГБ · ZGC
              </div>
              <button
                class="primary-btn"
                :disabled="isPrimaryDisabled"
                @click="handlePrimaryAction"
              >
                {{ primaryButtonLabel }}
              </button>
            </div>

            <div
              v-if="status?.primaryState === 'ready' && !status?.account"
              class="auth-hint"
            >
              Для запуска войдите в аккаунт во вкладке «Аккаунт».
            </div>
          </div>
        </section>

        <!-- TAB: ACCOUNT -->
        <section v-else-if="activeTab === 'account'" class="column-container">
          <div class="page-head">
            <div class="kicker mono">TELEGRAM OTP AUTH</div>
            <h1 class="page-title">Аккаунт AITU Gaming Hub</h1>
          </div>

          <div class="card account-card">
            <template v-if="status?.account">
              <div class="account-top">
                <div class="account-avatar">
                  {{ status.account.username.slice(0, 2).toUpperCase() }}
                </div>
                <div class="account-details">
                  <div class="account-nick">{{ status.account.username }}</div>
                  <div class="account-uuid mono">
                    {{ status.account.telegramTag }} · ID {{ status.account.telegramId }}
                  </div>
                </div>
                <button class="secondary-btn" @click="handleLogout">Выйти</button>
              </div>
              <div class="account-meta-grid">
                <div class="meta-cell">
                  <span class="meta-label">Статус сессии</span>
                  <span class="meta-value ok">Активна (safeStorage + aitu_session.json)</span>
                </div>
                <div class="meta-cell">
                  <span class="meta-label">Токен действителен до</span>
                  <span class="meta-value mono">{{ formattedExpiresAt }}</span>
                </div>
              </div>
            </template>

            <template v-else>
              <div class="auth-form">
                <div class="auth-form-head">
                  <div>
                    <div class="account-nick">
                      {{ otpStep === 1 ? 'Вход через Telegram' : 'Подтверждение кода' }}
                    </div>
                    <div class="account-sub">
                      <template v-if="otpStep === 1">
                        Код подтверждения придёт в Telegram-бота @aitu_gaming_bot (предварительно нажмите Start).
                      </template>
                      <template v-else>
                        Введите код подтверждения, отправленный ботом @aitu_gaming_bot для {{ telegramTagInput }}.
                      </template>
                    </div>
                  </div>
                </div>

                <div v-if="authError" class="error-box">
                  <div class="error-head mono">ОШИБКА АВТОРИЗАЦИИ</div>
                  <div class="error-msg">{{ authError }}</div>
                </div>

                <template v-if="otpStep === 1">
                  <div class="auth-fields">
                    <label class="field-group">
                      <span class="field-label mono">Telegram @username</span>
                      <input
                        v-model="telegramTagInput"
                        type="text"
                        class="text-input mono"
                        placeholder="@username"
                        :disabled="authBusy"
                        @keyup.enter="handleRequestCode"
                      />
                    </label>
                    <label class="field-group">
                      <span class="field-label mono">Ник в Minecraft</span>
                      <input
                        v-model="minecraftNickInput"
                        type="text"
                        class="text-input mono"
                        placeholder="Player"
                        :disabled="authBusy"
                        @keyup.enter="handleRequestCode"
                      />
                    </label>
                  </div>
                  <div class="btn-row">
                    <button
                      class="primary-btn"
                      :disabled="authBusy || !telegramTagInput.trim()"
                      @click="handleRequestCode"
                    >
                      {{ authBusy ? 'Отправка...' : 'Запросить код' }}
                    </button>
                  </div>
                </template>

                <template v-else>
                  <div class="auth-fields">
                    <label class="field-group">
                      <span class="field-label mono">Код из Telegram</span>
                      <input
                        v-model="otpCodeInput"
                        type="text"
                        class="text-input mono"
                        placeholder="123456"
                        :disabled="authBusy"
                        @keyup.enter="handleVerifyCode"
                      />
                    </label>
                  </div>
                  <div class="btn-row">
                    <button
                      class="primary-btn"
                      :disabled="authBusy || !otpCodeInput.trim()"
                      @click="handleVerifyCode"
                    >
                      {{ authBusy ? 'Проверка...' : 'Подтвердить и войти' }}
                    </button>
                    <button
                      class="secondary-btn"
                      type="button"
                      :disabled="authBusy"
                      @click="otpStep = 1; authError = null"
                    >
                      Назад
                    </button>
                  </div>
                </template>
              </div>
            </template>
          </div>
        </section>

        <!-- TAB: SETTINGS -->
        <section v-else-if="activeTab === 'settings'" class="column-container">
          <div class="page-head">
            <div class="kicker mono">КОНФИГУРАЦИЯ</div>
            <h1 class="page-title">Настройки</h1>
          </div>

          <!-- Section: Memory -->
          <div class="setting-section">
            <div class="setting-title">Память для игры</div>
            <div class="setting-desc">
              В системе доступно {{ status?.totalSystemMemoryGb ?? 16 }} ГБ ОЗУ.
              Рекомендуется {{ recommendedMemoryGb }} ГБ для стабильной работы сборки.
            </div>
            <div class="ram-pills">
              <button
                class="pill-btn"
                :class="{ active: settingsForm.memoryGb === recommendedMemoryGb }"
                @click="selectMemoryGb(recommendedMemoryGb)"
              >
                Рекомендуемая
              </button>
              <button
                v-for="gb in RAM_PRESETS"
                :key="gb"
                class="pill-btn"
                :class="{ active: settingsForm.memoryGb === gb }"
                @click="selectMemoryGb(gb)"
              >
                {{ gb }} ГБ
              </button>
            </div>
          </div>

          <!-- Section: Auto-connect -->
          <div class="setting-section row-between">
            <div>
              <div class="setting-title">Вход на сервер</div>
              <div class="setting-desc">Сразу подключаться к серверу после запуска игры</div>
            </div>
            <button
              class="toggle-btn"
              :class="{ active: settingsForm.autoConnectServer }"
              @click="toggleAutoConnect"
            >
              {{ settingsForm.autoConnectServer ? 'Включено' : 'Выключено' }}
            </button>
          </div>

          <!-- Section: Java Args -->
          <div class="setting-section">
            <div class="setting-title">Параметры Java</div>
            <div class="setting-desc">Дополнительные флаги JVM помимо Generational ZGC</div>
            <div class="input-row">
              <input
                v-model="settingsForm.javaArgsExtra"
                type="text"
                class="text-input mono"
                placeholder="-XX:+UseZGC -XX:+ZGenerational"
              />
              <button
                class="secondary-btn"
                @click="savePartialSettings({ javaArgsExtra: settingsForm.javaArgsExtra }, 'Параметры Java сохранены')"
              >
                Сохранить
              </button>
            </div>
          </div>

          <!-- Section: Manifest URL -->
          <div class="setting-section">
            <div class="setting-title">URL манифеста / CDN</div>
            <div class="setting-desc">Адрес эталонного manifest.json для синхронизации сборки</div>
            <div class="input-row">
              <input
                v-model="settingsForm.manifestUrl"
                type="text"
                class="text-input mono"
                placeholder="https://cdn.y-not-devs.com/manifest.json"
              />
              <button
                class="secondary-btn"
                @click="savePartialSettings({ manifestUrl: settingsForm.manifestUrl }, 'URL манифеста сохранён')"
              >
                Сохранить
              </button>
            </div>
          </div>

          <!-- Section: Files -->
          <div class="setting-section">
            <div class="setting-title">Файлы</div>
            <div class="setting-desc">Управление клиентом и проверка контрольных сумм</div>
            <div class="btn-row">
              <button class="secondary-btn" @click="handleOpenGameDir">Папка сборки</button>
              <button
                class="secondary-btn"
                :disabled="status?.primaryState === 'working' || status?.primaryState === 'running'"
                @click="handleVerifyAndRepair"
              >
                {{ status?.primaryState === 'working' ? 'Проверка...' : 'Проверить и восстановить' }}
              </button>
            </div>
          </div>

          <!-- Section: Data Dir -->
          <div class="setting-section">
            <div class="setting-title">Папка данных</div>
            <div class="path-box mono">{{ settingsForm.gameDir }}</div>
            <div class="btn-row">
              <button class="secondary-btn" @click="handleOpenGameDir">Открыть папку</button>
              <button
                class="secondary-btn"
                :disabled="status?.primaryState === 'working' || status?.primaryState === 'running'"
                @click="handleChooseGameDir"
              >
                Перенести...
              </button>
            </div>
          </div>

          <!-- Section: About -->
          <div class="setting-section last">
            <div class="setting-title">О лаунчере</div>
            <div class="about-grid mono">
              <span>Velvet Launcher v{{ status?.appVersion ?? '1.0.0' }}</span>
              <span>·</span>
              <span>Minecraft {{ status?.minecraftVersion ?? '1.21.1' }}</span>
              <span>·</span>
              <span>NeoForge {{ status?.neoforgeVersion ?? '21.1.264' }}</span>
            </div>
          </div>
        </section>

        <!-- TAB: LOGS -->
        <section v-else class="logs-container">
          <div class="logs-toolbar">
            <div>
              <div class="kicker mono">STDOUT / STDERR</div>
              <h1 class="page-title">Логи</h1>
            </div>
            <div class="btn-row">
              <button class="secondary-btn" @click="copyLogs">Скопировать лог</button>
              <button class="secondary-btn" @click="clearLogs">Очистить</button>
            </div>
          </div>
          <pre ref="logsTerminalRef" class="logs-terminal mono">{{
            logs.length ? logs.join('\n') : 'Логи клиента появятся здесь после запуска игры...'
          }}</pre>
        </section>
      </main>
    </div>
  </div>
</template>

<style scoped>
.app-layout {
  display: flex;
  width: 100vw;
  height: 100vh;
  background: var(--bg-content);
}

/* Sidebar */
.sidebar {
  width: 220px;
  flex-shrink: 0;
  background: var(--bg-sidebar);
  border-right: 1px solid var(--border-sidebar);
  display: flex;
  flex-direction: column;
  padding: 16px 12px;
}

.sidebar-header {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 4px 6px 18px;
}

.brand-text {
  display: flex;
  flex-direction: column;
}

.brand-name {
  font-size: 15px;
  font-weight: 700;
  letter-spacing: -0.01em;
}

.brand-sub {
  font-size: 10px;
  color: var(--text-muted);
  letter-spacing: 0.08em;
}

.sidebar-nav {
  display: flex;
  flex-direction: column;
  gap: 4px;
  flex: 1;
}

.menu-item {
  width: 100%;
  text-align: left;
  padding: 9px 12px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: space-between;
  transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
}

.menu-item:hover {
  background: #18181C;
  color: var(--text-primary);
}

.menu-item.active {
  background: #1A1A1E;
  border-color: #E4E4E7;
  color: var(--text-primary);
}

.menu-item.external {
  color: var(--text-muted);
}

.menu-count {
  font-size: 11px;
  color: var(--text-muted);
}

.sidebar-footer {
  padding: 12px 8px 4px;
  border-top: 1px solid var(--border-sidebar);
}

.footer-nick {
  font-size: 15px;
  font-weight: 600;
  color: #FFFFFF;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.footer-tag {
  font-size: 11px;
  color: #71717A;
  margin-top: 2px;
}

/* Main Pane */
.main-pane {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-content);
}

.window-bar {
  height: 36px;
  display: flex;
  justify-content: flex-end;
  align-items: center;
  padding: 0 12px;
  flex-shrink: 0;
}

.window-actions {
  display: flex;
  gap: 4px;
}

.win-btn {
  width: 28px;
  height: 26px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-muted);
  font-size: 12px;
  cursor: pointer;
}

.win-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.win-btn.close:hover {
  background: rgba(239, 68, 68, 0.2);
  color: #FCA5A5;
}

.scroll-area {
  flex: 1;
  overflow-y: auto;
  padding: 8px 32px 32px;
  display: flex;
  flex-direction: column;
}

.column-container {
  width: 100%;
  max-width: 720px;
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.page-head {
  margin-bottom: 4px;
}

.kicker {
  font-size: 11px;
  letter-spacing: 0.1em;
  color: var(--accent);
  margin-bottom: 4px;
}

.page-title {
  margin: 0;
  font-size: 24px;
  font-weight: 700;
  letter-spacing: -0.02em;
}

.badges-row {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 12px;
}

.badge {
  font-size: 11px;
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--bg-card);
  border: 1px solid var(--border-card);
  color: var(--text-secondary);
}

.badge.accent {
  border-color: rgba(255, 107, 0, 0.4);
  color: var(--accent);
}

.card {
  background: var(--bg-card);
  border: 1px solid var(--border-card);
  border-radius: 8px;
  padding: 18px 20px;
}

.server-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.server-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.online-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--success);
}

.server-name {
  font-size: 14px;
  font-weight: 600;
}

.server-addr {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 4px;
}

.launch-card {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.progress-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  color: var(--text-secondary);
}

.progress-track {
  height: 7px;
  border-radius: 999px;
  background: var(--bg-content);
  border: 1px solid var(--border-card);
  overflow: hidden;
}

.progress-fill {
  height: 100%;
  background: var(--accent);
  transition: width 0.2s ease;
}

.progress-fill.indeterminate {
  width: 35%;
  animation: slide 1.2s infinite ease-in-out;
}

@keyframes slide {
  0% { transform: translateX(-100%); }
  100% { transform: translateX(300%); }
}

.error-box {
  padding: 10px 12px;
  border-radius: 8px;
  background: rgba(239, 68, 68, 0.08);
  border: 1px solid rgba(239, 68, 68, 0.35);
}

.error-head {
  font-size: 10px;
  color: #FCA5A5;
  margin-bottom: 3px;
}

.error-msg {
  font-size: 12px;
  color: #FECACA;
  word-break: break-word;
}

.launch-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.launch-meta {
  font-size: 12px;
  color: var(--text-muted);
}

.auth-hint {
  font-size: 12px;
  color: var(--text-muted);
  text-align: right;
}

/* Buttons */
.primary-btn {
  min-width: 190px;
  height: 42px;
  padding: 0 24px;
  border: none;
  border-radius: 8px;
  background: var(--accent);
  color: #0A0A0B;
  font-size: 14px;
  font-weight: 700;
  cursor: pointer;
  transition: background 0.15s ease;
}

.primary-btn:hover:not(:disabled) {
  background: var(--accent-hover);
}

.primary-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

.secondary-btn {
  height: 36px;
  padding: 0 14px;
  border-radius: 8px;
  background: var(--bg-card);
  border: 1px solid var(--border-btn);
  color: var(--text-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
  transition: background 0.15s ease;
}

.secondary-btn:hover:not(:disabled) {
  background: var(--bg-hover);
}

.secondary-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}

/* Account */
.account-card {
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.account-top,
.account-empty {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.account-avatar {
  width: 44px;
  height: 44px;
  border-radius: 8px;
  background: #1C1C22;
  border: 1px solid var(--border-card);
  display: grid;
  place-items: center;
  font-weight: 700;
  color: var(--accent);
}

.account-details {
  flex: 1;
  min-width: 0;
}

.account-nick {
  font-size: 16px;
  font-weight: 600;
}

.account-uuid,
.account-sub {
  font-size: 12px;
  color: var(--text-muted);
  margin-top: 3px;
}

.account-meta-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 12px;
  padding-top: 14px;
  border-top: 1px solid var(--divider);
}

.meta-cell {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.meta-label {
  font-size: 11px;
  color: var(--text-muted);
}

.meta-value {
  font-size: 13px;
}

.meta-value.ok {
  color: var(--success);
}

/* Settings */
.setting-section {
  padding: 16px 0;
  border-bottom: 1px solid var(--divider);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.setting-section.last {
  border-bottom: none;
}

.setting-section.row-between {
  flex-direction: row;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}

.setting-title {
  font-size: 14px;
  font-weight: 600;
}

.setting-desc {
  font-size: 12px;
  color: var(--text-muted);
}

.ram-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 4px;
}

.pill-btn {
  height: 32px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--border-btn);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 500;
  cursor: pointer;
  transition: all 0.15s ease;
}

.pill-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.pill-btn.active {
  background: #FFFFFF;
  border-color: #FFFFFF;
  color: #0A0A0B;
  font-weight: 600;
}

.toggle-btn {
  height: 34px;
  min-width: 108px;
  padding: 0 14px;
  border-radius: 8px;
  border: 1px solid var(--border-btn);
  background: var(--bg-card);
  color: var(--text-secondary);
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;
}

.toggle-btn.active {
  background: #FFFFFF;
  border-color: #FFFFFF;
  color: #0A0A0B;
}

.input-row,
.btn-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
}

.text-input {
  flex: 1;
  height: 36px;
  padding: 0 12px;
  border-radius: 8px;
  border: 1px solid var(--border-card);
  background: var(--bg-card);
  color: var(--text-primary);
  font-size: 12px;
  outline: none;
}

.text-input:focus {
  border-color: #52525B;
}

.path-box {
  padding: 9px 12px;
  border-radius: 8px;
  background: var(--bg-card);
  border: 1px solid var(--border-card);
  font-size: 12px;
  color: var(--text-secondary);
  word-break: break-all;
}

.about-grid {
  display: flex;
  gap: 8px;
  font-size: 12px;
  color: var(--text-muted);
}

/* Logs */
.logs-container {
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 14px;
  min-height: 0;
}

.logs-toolbar {
  display: flex;
  align-items: flex-end;
  justify-content: space-between;
  gap: 16px;
}

.logs-terminal {
  flex: 1;
  margin: 0;
  padding: 14px;
  border-radius: 8px;
  background: var(--bg-card);
  border: 1px solid var(--border-card);
  color: #D4D4D8;
  font-size: 12px;
  line-height: 1.55;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-all;
  user-select: text;
}

.auth-form {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.auth-form-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
}

.auth-fields {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
  gap: 12px;
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.field-label {
  font-size: 11px;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  text-transform: uppercase;
}
</style>
