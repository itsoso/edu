import AsyncStorage from '@react-native-async-storage/async-storage'
import type { DeskSessionState, DeskSubject } from './api'

export type DeskRhythmKey = 'standard' | 'gentle' | 'challenge' | 'compact'
export type DeskSleepGuardHour = 21 | 22 | 23

export type DeskRhythmPreset = {
  key: DeskRhythmKey
  label: string
  backendPreset: 'standard' | 'challenge'
  earlyMin: number
  lateMin: number
}

export const DESK_RHYTHM_PRESETS: readonly DeskRhythmPreset[] = [
  { key: 'standard', label: '标准 4/10分', backendPreset: 'standard', earlyMin: 4, lateMin: 10 },
  { key: 'gentle', label: '温和 5/12分', backendPreset: 'standard', earlyMin: 5, lateMin: 12 },
  { key: 'challenge', label: '压轴 6/14分', backendPreset: 'challenge', earlyMin: 6, lateMin: 14 },
  { key: 'compact', label: '紧凑 3/8分', backendPreset: 'standard', earlyMin: 3, lateMin: 8 },
] as const

export const DESK_SLEEP_HOURS: readonly DeskSleepGuardHour[] = [21, 22, 23] as const

export type DeskPacingPrefs = {
  rhythmKey: DeskRhythmKey
  sleepGuardEnabled: boolean
  sleepGuardHour: DeskSleepGuardHour
  slipSentinelEnabled?: boolean
  defaultSubject?: DeskSubject
}

export const DEFAULT_DESK_PACING_PREFS: DeskPacingPrefs = {
  rhythmKey: 'standard',
  sleepGuardEnabled: true,
  sleepGuardHour: 22,
  slipSentinelEnabled: true,
  defaultSubject: '数学',
}

const PACING_STORAGE_KEY = 'edu.desk.pacingPrefs.v1'

export function getRhythmPreset(key: DeskRhythmKey): DeskRhythmPreset {
  return DESK_RHYTHM_PRESETS.find((p) => p.key === key) || DESK_RHYTHM_PRESETS[0]
}

export function buildDeskStartProblemPayload(
  rhythmKey: DeskRhythmKey,
  rawLabel: string,
  subject?: DeskSubject
): {
  label?: string
  preset: 'standard' | 'challenge'
  early_min: number
  late_min: number
  subject?: DeskSubject
} {
  const cfg = getRhythmPreset(rhythmKey)
  const trimmed = rawLabel.trim()
  return {
    label: trimmed || undefined,
    preset: cfg.backendPreset,
    early_min: cfg.earlyMin,
    late_min: cfg.lateMin,
    ...(subject ? { subject } : {}),
  }
}

export type NormalizedBox = { x1: number; y1: number; x2: number; y2: number }

export function isValidBbox(b: unknown): b is [number, number, number, number] {
  if (!Array.isArray(b) || b.length !== 4) return false
  const [x1, y1, x2, y2] = b
  if (
    typeof x1 !== 'number' ||
    typeof y1 !== 'number' ||
    typeof x2 !== 'number' ||
    typeof y2 !== 'number'
  ) {
    return false
  }
  if (![x1, y1, x2, y2].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) {
    return false
  }
  return x2 > x1 && y2 > y1
}

/**
 * 将「点选单题」或窄标点框扩展成适合整道初三数学题 (含题干+配图) 的安全裁剪区.
 * 若传入框本身宽和高已 >= minSpan，则保留并做 [0, 1] 边界钳制。
 */
export function expandBoxToProblemCrop(
  box: NormalizedBox,
  minWidth = 0.48,
  minHeight = 0.34
): NormalizedBox {
  const lx1 = Math.max(0, Math.min(1, Math.min(box.x1, box.x2)))
  const lx2 = Math.max(0, Math.min(1, Math.max(box.x1, box.x2)))
  const ly1 = Math.max(0, Math.min(1, Math.min(box.y1, box.y2)))
  const ly2 = Math.max(0, Math.min(1, Math.max(box.y1, box.y2)))
  const cx = (lx1 + lx2) / 2
  const cy = (ly1 + ly2) / 2
  const w = Math.min(1, Math.max(lx2 - lx1, minWidth))
  const h = Math.min(1, Math.max(ly2 - ly1, minHeight))
  let x1 = cx - w / 2
  let x2 = cx + w / 2
  if (x1 < 0) {
    x2 = Math.min(1, x2 - x1)
    x1 = 0
  }
  if (x2 > 1) {
    x1 = Math.max(0, x1 - (x2 - 1))
    x2 = 1
  }
  let y1 = cy - h / 2
  let y2 = cy + h / 2
  if (y1 < 0) {
    y2 = Math.min(1, y2 - y1)
    y1 = 0
  }
  if (y2 > 1) {
    y1 = Math.max(0, y1 - (y2 - 1))
    y2 = 1
  }
  return {
    x1: Number(x1.toFixed(4)),
    y1: Number(y1.toFixed(4)),
    x2: Number(x2.toFixed(4)),
    y2: Number(y2.toFixed(4)),
  }
}

export async function loadDeskPacingPrefs(): Promise<DeskPacingPrefs> {
  try {
    const raw = await AsyncStorage.getItem(PACING_STORAGE_KEY)
    if (!raw) return DEFAULT_DESK_PACING_PREFS
    const parsed = JSON.parse(raw)
    const validRhythm = DESK_RHYTHM_PRESETS.some((p) => p.key === parsed?.rhythmKey)
      ? (parsed.rhythmKey as DeskRhythmKey)
      : DEFAULT_DESK_PACING_PREFS.rhythmKey
    const validHour = DESK_SLEEP_HOURS.includes(parsed?.sleepGuardHour)
      ? (parsed.sleepGuardHour as DeskSleepGuardHour)
      : DEFAULT_DESK_PACING_PREFS.sleepGuardHour
    return {
      rhythmKey: validRhythm,
      sleepGuardEnabled:
        typeof parsed?.sleepGuardEnabled === 'boolean'
          ? parsed.sleepGuardEnabled
          : DEFAULT_DESK_PACING_PREFS.sleepGuardEnabled,
      sleepGuardHour: validHour,
      slipSentinelEnabled:
        typeof parsed?.slipSentinelEnabled === 'boolean'
          ? parsed.slipSentinelEnabled
          : true,
      defaultSubject: parsed?.defaultSubject === '科学' ? '科学' : '数学',
    }
  } catch {
    return DEFAULT_DESK_PACING_PREFS
  }
}

export async function saveDeskPacingPrefs(prefs: DeskPacingPrefs): Promise<void> {
  try {
    await AsyncStorage.setItem(PACING_STORAGE_KEY, JSON.stringify(prefs))
  } catch {
    /* ignore storage quota errors */
  }
}

/**
 * 比较两次 2.5s 轮询返回的 DeskSessionState 是否在界面可见字段上完全一致.
 *
 * 忽略后台每次轮询都会递增/递减、但不影响当前屏幕显示的字段：
 * - pair_code_expires_in（界面不展示倒计时）
 * - camera_last_seen_age_sec（仅按是否 > 45s 决定 cameraStale）
 * - problem.elapsed_sec（当 showClock=false 时界面不显示计时器）
 */
export function isDeskSessionVisuallyEqual(
  prev: DeskSessionState | null,
  next: DeskSessionState | null,
  includeElapsed = false
): boolean {
  if (prev === next) return true
  if (!prev || !next) return false

  const prevStale = Boolean(prev.camera_connected && (prev.camera_last_seen_age_sec ?? 0) > 45)
  const nextStale = Boolean(next.camera_connected && (next.camera_last_seen_age_sec ?? 0) > 45)

  if (
    prev.session_id !== next.session_id ||
    prev.experiment_mode !== next.experiment_mode ||
    (prev.default_subject ?? '数学') !== (next.default_subject ?? '数学') ||
    prev.sleep_guard_enabled !== next.sleep_guard_enabled ||
    prev.sleep_guard_hour !== next.sleep_guard_hour ||
    prev.sleep_guard_active !== next.sleep_guard_active ||
    Boolean(prev.slip_sentinel_enabled ?? true) !== Boolean(next.slip_sentinel_enabled ?? true) ||
    prev.pair_code !== next.pair_code ||
    prev.camera_connected !== next.camera_connected ||
    prev.camera_client !== next.camera_client ||
    prevStale !== nextStale ||
    (prev.camera_telemetry?.battery_pct ?? null) !== (next.camera_telemetry?.battery_pct ?? null) ||
    Boolean(prev.camera_telemetry?.charging) !== Boolean(next.camera_telemetry?.charging) ||
    (prev.camera_telemetry?.thermal ?? 'nominal') !== (next.camera_telemetry?.thermal ?? 'nominal') ||
    (prev.camera_telemetry?.lan_preview_url ?? null) !== (next.camera_telemetry?.lan_preview_url ?? null) ||
    Boolean(prev.has_preview_frame) !== Boolean(next.has_preview_frame) ||
    (prev.preview_revision ?? 0) !== (next.preview_revision ?? 0) ||
    Boolean(prev.has_live_frame) !== Boolean(next.has_live_frame) ||
    Boolean(prev.has_sheet_frame) !== Boolean(next.has_sheet_frame) ||
    (prev.sheet_revision ?? 0) !== (next.sheet_revision ?? 0) ||
    prev.paused !== next.paused ||
    prev.occluded !== next.occluded ||
    prev.ended !== next.ended ||
    prev.camera_settings?.zoom !== next.camera_settings?.zoom ||
    prev.camera_settings?.rotation !== next.camera_settings?.rotation ||
    Boolean(prev.camera_settings?.dim_screen) !== Boolean(next.camera_settings?.dim_screen) ||
    (prev.camera_settings?.exposure ?? 'standard') !== (next.camera_settings?.exposure ?? 'standard') ||
    Boolean(prev.camera_settings?.live_view) !== Boolean(next.camera_settings?.live_view) ||
    (prev.pending_camera_cmd?.id ?? null) !== (next.pending_camera_cmd?.id ?? null)
  ) {
    return false
  }

  const pp = prev.problem
  const np = next.problem
  if (pp === np) return true
  if (!pp || !np) return false

  if (
    pp.problem_id !== np.problem_id ||
    pp.label !== np.label ||
    (pp.subject ?? '数学') !== (np.subject ?? '数学') ||
    pp.preset !== np.preset ||
    pp.early_min !== np.early_min ||
    pp.late_min !== np.late_min ||
    pp.effective_late_min !== np.effective_late_min ||
    (includeElapsed && pp.elapsed_sec !== np.elapsed_sec) ||
    pp.has_clean_frame !== np.has_clean_frame ||
    (pp.clean_revision ?? 0) !== (np.clean_revision ?? 0) ||
    pp.draft_frame_count !== np.draft_frame_count ||
    pp.draft_revision !== np.draft_revision ||
    Boolean(pp.draft_analysis_warm) !== Boolean(np.draft_analysis_warm) ||
    (pp.draft_legible !== false) !== (np.draft_legible !== false) ||
    pp.blueprint_status !== np.blueprint_status ||
    pp.hints_used !== np.hints_used ||
    pp.max_hints !== np.max_hints ||
    (pp.redo_mode ?? '') !== (np.redo_mode ?? '') ||
    (pp.source_mistake_id ?? null) !== (np.source_mistake_id ?? null) ||
    pp.misread_count !== np.misread_count ||
    pp.late_reminded !== np.late_reminded ||
    (pp.pending_invite?.kind ?? null) !== (np.pending_invite?.kind ?? null) ||
    (pp.pending_invite?.message ?? null) !== (np.pending_invite?.message ?? null) ||
    (pp.pending_invite?.created_at ?? null) !== (np.pending_invite?.created_at ?? null) ||
    (pp.slip_alert?.id ?? null) !== (np.slip_alert?.id ?? null) ||
    (pp.slip_alert?.message ?? null) !== (np.slip_alert?.message ?? null) ||
    (pp.last_verification?.ts ?? null) !== (np.last_verification?.ts ?? null) ||
    (pp.last_verification?.verdict ?? null) !== (np.last_verification?.verdict ?? null) ||
    JSON.stringify(pp.problem_extract ?? null) !== JSON.stringify(np.problem_extract ?? null) ||
    JSON.stringify(pp.hints_given ?? []) !== JSON.stringify(np.hints_given ?? [])
  ) {
    return false
  }

  return true
}
