import AsyncStorage from '@react-native-async-storage/async-storage'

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
}

export const DEFAULT_DESK_PACING_PREFS: DeskPacingPrefs = {
  rhythmKey: 'standard',
  sleepGuardEnabled: true,
  sleepGuardHour: 22,
}

const PACING_STORAGE_KEY = 'edu.desk.pacingPrefs.v1'

export function getRhythmPreset(key: DeskRhythmKey): DeskRhythmPreset {
  return DESK_RHYTHM_PRESETS.find((p) => p.key === key) || DESK_RHYTHM_PRESETS[0]
}

export function buildDeskStartProblemPayload(
  rhythmKey: DeskRhythmKey,
  rawLabel: string
): {
  label?: string
  preset: 'standard' | 'challenge'
  early_min: number
  late_min: number
} {
  const cfg = getRhythmPreset(rhythmKey)
  const trimmed = rawLabel.trim()
  return {
    label: trimmed || undefined,
    preset: cfg.backendPreset,
    early_min: cfg.earlyMin,
    late_min: cfg.lateMin,
  }
}

export type NormalizedBox = { x1: number; y1: number; x2: number; y2: number }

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
