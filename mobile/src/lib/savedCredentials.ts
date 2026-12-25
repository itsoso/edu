/**
 * 安全记住用户名和密码 — 仅使用系统 Keychain / Android Keystore 存储凭据.
 *
 * 与 Bearer token 的 service ('life.executor.edu') 严格隔离,
 * 确保退出登录或 token 过期调用 clearToken() 时不会误删已记住的账号密码.
 * AsyncStorage 仅保存 '0' / '1' 勾选偏好标记, 绝不写入明文密码.
 */
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Keychain from 'react-native-keychain'

export const SAVED_CREDENTIALS_SERVICE = 'life.executor.edu.credentials'
export const REMEMBER_PREF_KEY = 'edu.auth.rememberCredentials.v1'

export type SavedLoginCredentials = {
  username: string
  password: string
}

export type LoadedCredentialsState = {
  remember: boolean
  credentials: SavedLoginCredentials | null
}

export async function loadRememberedCredentials(): Promise<LoadedCredentialsState> {
  try {
    const pref = await AsyncStorage.getItem(REMEMBER_PREF_KEY)
    if (pref === '0') {
      return { remember: false, credentials: null }
    }
    const creds = await Keychain.getGenericPassword({
      service: SAVED_CREDENTIALS_SERVICE,
    })
    if (creds && creds.username && creds.password) {
      return {
        remember: true,
        credentials: {
          username: creds.username,
          password: creds.password,
        },
      }
    }
    return { remember: true, credentials: null }
  } catch {
    return { remember: true, credentials: null }
  }
}

export async function saveRememberedCredentials(
  username: string,
  password: string
): Promise<boolean> {
  const cleanUser = username.trim().toLowerCase()
  if (!cleanUser || !password) {
    return false
  }
  try {
    const accessible = (Keychain as any)?.ACCESSIBLE
      ?.WHEN_UNLOCKED_THIS_DEVICE_ONLY
    const opts = accessible
      ? { service: SAVED_CREDENTIALS_SERVICE, accessible }
      : { service: SAVED_CREDENTIALS_SERVICE }
    const saved = await Keychain.setGenericPassword(cleanUser, password, opts)
    if (!saved) {
      return false
    }
    await AsyncStorage.setItem(REMEMBER_PREF_KEY, '1')
    return true
  } catch {
    return false
  }
}

export async function clearRememberedCredentials(): Promise<boolean> {
  let ok = true
  try {
    await Keychain.resetGenericPassword({
      service: SAVED_CREDENTIALS_SERVICE,
    })
  } catch {
    ok = false
  }
  try {
    await AsyncStorage.setItem(REMEMBER_PREF_KEY, '0')
  } catch {
    ok = false
  }
  return ok
}
