import AsyncStorage from '@react-native-async-storage/async-storage'
import type { DeskCameraExposure } from './api'

export type DeskDeviceRole = 'observatory' | 'camera'

const DEVICE_ROLE_KEY = 'edu.desk.deviceRole.v1'

export const DESK_EXPOSURE_BIAS: Record<DeskCameraExposure, number> = {
  anti_glare: -0.5,
  standard: -0.25,
  bright: 0.15,
}

export const DESK_EXPOSURE_LABELS: Record<DeskCameraExposure, string> = {
  anti_glare: '🕶️ 抗反光',
  standard: '🌤 标准',
  bright: '💡 提亮',
}

export function normalizeDeskExposure(raw: unknown): DeskCameraExposure {
  if (raw === 'anti_glare' || raw === 'bright') return raw
  return 'standard'
}

export function nextDeskExposure(cur: DeskCameraExposure | undefined): DeskCameraExposure {
  if (cur === 'anti_glare') return 'bright'
  if (cur === 'bright') return 'standard'
  return 'anti_glare'
}

export async function loadDeskDeviceRole(): Promise<DeskDeviceRole | null> {
  try {
    const raw = await AsyncStorage.getItem(DEVICE_ROLE_KEY)
    if (raw === 'camera' || raw === 'observatory') return raw
    return null
  } catch {
    return null
  }
}

export async function saveDeskDeviceRole(role: DeskDeviceRole): Promise<boolean> {
  try {
    await AsyncStorage.setItem(DEVICE_ROLE_KEY, role)
    return true
  } catch (e) {
    console.warn('[deskDeviceRole] save failed:', e)
    return false
  }
}

export async function clearDeskDeviceRole(): Promise<boolean> {
  try {
    await AsyncStorage.removeItem(DEVICE_ROLE_KEY)
    return true
  } catch (e) {
    console.warn('[deskDeviceRole] clear failed:', e)
    return false
  }
}
