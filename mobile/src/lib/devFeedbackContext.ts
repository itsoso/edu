/**
 * Mobile (RN) 产品反馈脱敏上下文采集 + AsyncStorage draft_id 防重提交缓存.
 */
import { Dimensions, Platform } from 'react-native'
import AsyncStorage from '@react-native-async-storage/async-storage'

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

export type MobileDiagnostics = {
  appVersion: string
  buildNumber: string
  platform: string
  osVersion: string
  channel: string
  screenWidth: number
  screenHeight: number
}

const MAX_NET = 25
const MAX_ERR = 10
const DRAFT_CACHE_KEY = 'edu_dev_feedback_draft_map_v1'

const SCREEN_TO_ROUTE: Record<string, string> = {
  asktrend: '/agent',
  agent: '/agent',
  home: '/today',
  dashboard: '/today',
  mistakes: '/mistakes',
  practice: '/practice',
  essays: '/essays',
  more: '/more',
  trends: '/trends',
  plan: '/plan',
  journal: '/journal',
  reports: '/reports',
  methods: '/methods',
  desk: '/desk',
  deskcamera: '/desk',
  schedule: '/schedule',
  assignments: '/assignments',
  insights: '/profile',
  settings: '/settings',
  feynman: '/practice',
  feynmannew: '/practice',
  feynmanhistory: '/practice',
  coach: '/reports',
}

const ALLOWED_PREFIXES = [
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
  '/more',
]

const netBuf: NetworkBreadcrumb[] = []
const errBuf: ErrorBreadcrumb[] = []

export function redactFeedbackText(raw: string, maxLen = 240): string {
  return String(raw || '')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_JWT]')
    .replace(/\b(?:bearer|token|authorization)\s*[:=]?\s*[A-Za-z0-9._~+/=-]{12,}/gi, '[REDACTED_TOKEN]')
    .replace(/([?&](?:token|access_token|key|secret|password|code|cookie)=)[^&#\s]+/gi, '$1[REDACTED]')
    .replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, '[REDACTED_EMAIL]')
    .replace(/(?<!\d)1[3-9]\d{9}(?!\d)/g, '[REDACTED_PHONE]')
    .trim()
    .slice(0, maxLen)
}

export function sanitizeMobileRoute(raw?: string): string {
  if (!raw) return ''
  const s = raw.split('?')[0].split('#')[0].trim()
  if (!s) return ''
  if (!s.startsWith('/')) {
    return SCREEN_TO_ROUTE[s.toLowerCase()] || ''
  }
  const norm = s.replace(/\/\d+(?=\/|$)/g, '/:id').replace(/\/[0-9a-fA-F]{16,}(?=\/|$)/g, '/:id')
  for (const p of ALLOWED_PREFIXES) {
    if (norm === p || norm.startsWith(`${p}/`)) {
      return norm.slice(0, 80)
    }
  }
  return ''
}

export function recordMobileNetworkBreadcrumb(entry: {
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
  netBuf.push({
    ts: new Date().toISOString(),
    method: (entry.method || 'GET').toUpperCase().slice(0, 10),
    path: cleanPath,
    status: entry.status,
    duration_ms: entry.duration_ms !== undefined ? Math.max(0, Math.round(entry.duration_ms)) : undefined,
  })
  if (netBuf.length > MAX_NET) {
    netBuf.splice(0, netBuf.length - MAX_NET)
  }
}

export function recordMobileErrorBreadcrumb(entry: {
  name?: string
  message: string
  route?: string
  code?: string
}): void {
  const msg = redactFeedbackText(entry.message, 240)
  if (!msg) return
  errBuf.push({
    ts: new Date().toISOString(),
    name: entry.name ? redactFeedbackText(entry.name, 64) : undefined,
    message: msg,
    route: entry.route ? sanitizeMobileRoute(entry.route) : undefined,
    code: entry.code ? redactFeedbackText(entry.code, 48) : undefined,
  })
  if (errBuf.length > MAX_ERR) {
    errBuf.splice(0, errBuf.length - MAX_ERR)
  }
}

export function getMobileDiagnostics(): MobileDiagnostics {
  const win = Dimensions.get('window')
  return {
    appVersion: '1.0',
    buildNumber: '67',
    platform: Platform.OS,
    osVersion: String(Platform.Version || ''),
    channel: 'mobile-rn',
    screenWidth: Math.round(win.width),
    screenHeight: Math.round(win.height),
  }
}

export function collectMobileFeedbackContext(route?: string) {
  return {
    route: sanitizeMobileRoute(route),
    app_diagnostics: getMobileDiagnostics(),
    network_breadcrumbs: [...netBuf],
    error_breadcrumbs: [...errBuf],
  }
}

export async function getSubmittedFeedbackId(draftId?: string): Promise<number | null> {
  if (!draftId) return null
  try {
    const raw = await AsyncStorage.getItem(DRAFT_CACHE_KEY)
    if (!raw) return null
    const map = JSON.parse(raw)
    const val = map && typeof map === 'object' ? map[draftId] : null
    return typeof val === 'number' && val > 0 ? val : null
  } catch {
    return null
  }
}

export async function saveSubmittedFeedbackId(draftId: string, feedbackId: number): Promise<void> {
  if (!draftId) return
  try {
    const raw = await AsyncStorage.getItem(DRAFT_CACHE_KEY)
    const map = raw ? JSON.parse(raw) : {}
    const next = typeof map === 'object' && map ? map : {}
    next[draftId] = feedbackId
    const trimmed = Object.fromEntries(Object.entries(next).slice(-50))
    await AsyncStorage.setItem(DRAFT_CACHE_KEY, JSON.stringify(trimmed))
  } catch {
    /* ignore */
  }
}
