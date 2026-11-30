const MAX_LOG_LINES = 1000
const logBuffer: string[] = []
let emitter: ((line: string) => void) | null = null

function formatTime(): string {
  const now = new Date()
  const hh = String(now.getHours()).padStart(2, '0')
  const mm = String(now.getMinutes()).padStart(2, '0')
  const ss = String(now.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

export function setLogEmitter(fn: ((line: string) => void) | null): void {
  emitter = fn
}

export function appendLog(line: string): void {
  const clean = line.replace(/\r$/, '')
  if (!clean) return
  logBuffer.push(clean)
  if (logBuffer.length > MAX_LOG_LINES) {
    logBuffer.splice(0, logBuffer.length - MAX_LOG_LINES)
  }
  emitter?.(clean)
}

export function logInfo(source: string, message: string): void {
  appendLog(`[${formatTime()}] [${source}] ${message}`)
}

export function logError(source: string, message: string): void {
  appendLog(`[${formatTime()}] [${source}:ERROR] ${message}`)
}

export function getLogHistory(): string[] {
  return [...logBuffer]
}

export function clearLogHistory(): void {
  logBuffer.length = 0
}

