/**
 * 客户端产品反馈上下文采集（脱敏环形缓冲 + draft_id 去重缓存）.
 * 严格遵循隐私边界：不采集请求体/响应体、剥离查询参数与动态数字 ID、清洗令牌/邮箱/手机号。
 */

export type NetworkBreadcrumb = {
  ts: string
  method: string
  path: string
  status?: number
  duration_ms?: number
}

export type ErrorBreadcrumb = {
  ts: string
  name?: string
  message: string
  route?: string
  code?: string
}

export type AppDiagnostics = {
  appVersion: string
  platform: string
  channel: string
  screenWidth?: number
  screenHeight?: number
  locale?: string
}

const MAX_NET_BREADCRUMBS = 25
const MAX_ERR_BREADCRUMBS = 10
const DRAFT_CACHE_KEY = 'edu_dev_feedback_draft_map_v1'

const ALLOWED_ROUTE_PREFIXES = [
  '/agent',
  '/today',
  '/plan',
  '/trends',
  '/mistakes',
  '/practice',
  '/essays',
  '/journal',
  '/reports',
  '/methods',
  '/desk',
  '/schedule',
  '/assignments',
  '/profile',
  '/settings',
  '/privacy',
  '/support',
  '/login',
  '/more',
]

const netBuffer: NetworkBreadcrumb[] = []
const errBuffer: ErrorBreadcrumb[] = []

export function redactText(raw: string, maxLen = 240): string {
  return String(raw || '')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\b(?:bearer|token|authorization)\s*[:=]?\s*[A-Za-z0-9._~+/=-]{12,}/gi, '[REDACTED_TOKEN]')
    .replace(/([?&](?:token|access_token|key|secret|password|code|cookie)=)[^&#\s]+/gi, '$1[REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
    .trim()
    .slice(0, maxLen)
}

export function sanitizeRoute(pathname?: string): string {
  if (!pathname) return ''
  const base = pathname.split('?')[0].split('#')[0].trim()
  if (!base) return ''
  const norm = base.replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[0-9a-fA-F]{16,}(?=\/|$)/g, '/:id')
  if (norm === '/') return '/today'
  for (const prefix of ALLOWED_ROUTE_PREFIXES) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) {
      return norm.slice(0, 80)
    }
  }
  return ''
}

export function recordNetworkBreadcrumb(entry: {
  method: string
  path: string
  status?: number
  duration_ms?: number
}): void {
  const cleanPath = String(entry.path || '')
    .split('?')[0]
    .split('#')[0]
    .replace(/\/\d+(?=\/|$)/g, '/:id')
    .replace(/\/[0-9a-fA-F]{16,}(?=\/|$)/g, '/:id')
    .slice(0, 120)
  if (!cleanPath.startsWith('/')) return
  netBuffer.push({
    ts: new Date().toISOString(),
    method: (entry.method || 'GET').toUpperCase().slice(0, 10),
    path: cleanPath,
    status: entry.status,
    duration_ms: entry.duration_ms !== undefined ? Math.max(0, Math.round(entry.duration_ms)) : undefined,
  })
  if (netBuffer.length > MAX_NET_BREADCRUMBS) {
    netBuffer.splice(0, netBuffer.length - MAX_NET_BREADCRUMBS)
  }
}

export function recordErrorBreadcrumb(entry: {
  name?: string
  message: string
  route?: string
  code?: string
}): void {
  const msg = redactText(entry.message, 240)
  if (!msg) return
  errBuffer.push({
    ts: new Date().toISOString(),
    name: entry.name ? redactText(entry.name, 64) : undefined,
    message: msg,
    route: entry.route ? sanitizeRoute(entry.route) : undefined,
    code: entry.code ? redactText(entry.code, 48) : undefined,
  })
  if (errBuffer.length > MAX_ERR_BREADCRUMBS) {
    errBuffer.splice(0, errBuffer.length - MAX_ERR_BREADCRUMBS)
  }
}

export function getWebDiagnostics(): AppDiagnostics {
  return {
    appVersion: '1.0.0',
    platform: 'web',
    channel: 'web',
    screenWidth: typeof window !== 'undefined' ? window.innerWidth : undefined,
    screenHeight: typeof window !== 'undefined' ? window.innerHeight : undefined,
    locale: typeof navigator !== 'undefined' ? navigator.language : undefined,
  }
}

export function collectDevFeedbackContext(currentRoute?: string) {
  const route = sanitizeRoute(
    currentRoute ?? (typeof window !== 'undefined' ? window.location.pathname : '')
  )
  return {
    route,
    app_diagnostics: getWebDiagnostics(),
    network_breadcrumbs: [...netBuffer],
    error_breadcrumbs: [...errBuffer],
  }
}

export function resetDevFeedbackBreadcrumbs(): void {
  netBuffer.length = 0
  errBuffer.length = 0
}

function readDraftCache(): Record<string, number> {
  if (typeof window === 'undefined' || !window.localStorage) return {}
  try {
    const raw = window.localStorage.getItem(DRAFT_CACHE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

export function getSubmittedFeedbackId(draftId?: string): number | null {
  if (!draftId) return null
  const val = readDraftCache()[draftId]
  return typeof val === 'number' && val > 0 ? val : null
}

export function saveSubmittedFeedbackId(draftId: string, feedbackId: number): void {
  if (!draftId || typeof window === 'undefined' || !window.localStorage) return
  try {
    const map = readDraftCache()
    map[draftId] = feedbackId
    const entries = Object.entries(map).slice(-50)
    window.localStorage.setItem(DRAFT_CACHE_KEY, JSON.stringify(Object.fromEntries(entries)))
  } catch {
    /* ignore storage quota errors */
  }
}
