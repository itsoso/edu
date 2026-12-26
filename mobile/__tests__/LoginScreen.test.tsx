import { describe, it, expect, jest, beforeEach } from '@jest/globals'
import React from 'react'
import { Alert } from 'react-native'
import renderer, { act } from 'react-test-renderer'
import AsyncStorage from '@react-native-async-storage/async-storage'
import * as Keychain from 'react-native-keychain'
import LoginScreen from '../src/screens/LoginScreen'
import {
  clearRememberedCredentials,
  loadRememberedCredentials,
  REMEMBER_PREF_KEY,
  SAVED_CREDENTIALS_SERVICE,
  saveRememberedCredentials,
} from '../src/lib/savedCredentials'

const mockLogin = jest.fn()
const mockAuthState = { sessionExpired: false }
const mockAuthProvider = jest.fn(async () => ({ provider: 'local' as 'local' | 'health' }))

jest.mock('../src/lib/auth', () => ({
  useAuth: () => ({
    login: mockLogin,
    sessionExpired: mockAuthState.sessionExpired,
  }),
}))

jest.mock('../src/lib/api', () => ({
  api: {
    authProvider: () => mockAuthProvider(),
  },
}))

async function flushPromises() {
  await act(async () => {
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  })
}

function makeNav() {
  return { navigate: jest.fn() }
}

describe('savedCredentials (Keychain 安全记住账号密码)', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    await AsyncStorage.clear()
  })

  it('saveRememberedCredentials 仅将密码写入独立 Keychain service，AsyncStorage 不含明文密码', async () => {
    const ok = await saveRememberedCredentials('  Liyan.Pan@Gmail.com ', 'S3cret!Pass')
    expect(ok).toBe(true)
    expect(Keychain.setGenericPassword).toHaveBeenCalledWith(
      'liyan.pan@gmail.com',
      'S3cret!Pass',
      expect.objectContaining({ service: SAVED_CREDENTIALS_SERVICE })
    )
    const prefVal = await AsyncStorage.getItem(REMEMBER_PREF_KEY)
    expect(prefVal).toBe('1')
    const allKeys = await AsyncStorage.getAllKeys()
    for (const k of allKeys) {
      const v = await AsyncStorage.getItem(k)
      expect(v || '').not.toContain('S3cret!Pass')
    }
  })

  it('loadRememberedCredentials 有凭据时返回，偏好为 0 时直接跳过 Keychain 读取', async () => {
    ;(Keychain.getGenericPassword as unknown as { mockResolvedValueOnce: (v: any) => void }).mockResolvedValueOnce({
      username: 'liyan',
      password: 'pw-value-123',
      service: SAVED_CREDENTIALS_SERVICE,
      storage: 'keychain',
    })
    const loaded = await loadRememberedCredentials()
    expect(loaded).toEqual({
      remember: true,
      credentials: { username: 'liyan', password: 'pw-value-123' },
    })

    jest.clearAllMocks()
    await AsyncStorage.setItem(REMEMBER_PREF_KEY, '0')
    const disabled = await loadRememberedCredentials()
    expect(disabled).toEqual({ remember: false, credentials: null })
    expect(Keychain.getGenericPassword).not.toHaveBeenCalled()
  })

  it('clearRememberedCredentials 重置独立 Keychain service 并写入 0 偏好', async () => {
    const ok = await clearRememberedCredentials()
    expect(ok).toBe(true)
    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
      service: SAVED_CREDENTIALS_SERVICE,
    })
    expect(await AsyncStorage.getItem(REMEMBER_PREF_KEY)).toBe('0')
  })
})

describe('LoginScreen 记住用户名和密码交互', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    await AsyncStorage.clear()
    jest.spyOn(Alert, 'alert').mockImplementation(() => {})
    mockLogin.mockReset()
    mockLogin.mockImplementation(async () => undefined)
    mockAuthState.sessionExpired = false
    mockAuthProvider.mockReset()
    mockAuthProvider.mockImplementation(async () => ({ provider: 'local' }))
    ;(Keychain.getGenericPassword as unknown as { mockResolvedValue: (v: any) => void }).mockResolvedValue(false)
    ;(Keychain.setGenericPassword as unknown as { mockResolvedValue: (v: any) => void }).mockResolvedValue({
      service: SAVED_CREDENTIALS_SERVICE,
      storage: 'keychain',
    })
    ;(Keychain.resetGenericPassword as unknown as { mockResolvedValue: (v: any) => void }).mockResolvedValue(true)
  })

  it('挂载时自动回填已保存的用户名和密码并显示「清除已保存」', async () => {
    ;(Keychain.getGenericPassword as unknown as { mockResolvedValueOnce: (v: any) => void }).mockResolvedValueOnce({
      username: 'liyan',
      password: 'savedPassword9',
      service: SAVED_CREDENTIALS_SERVICE,
      storage: 'keychain',
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <LoginScreen navigation={makeNav()} route={{ params: { switchRole: true } }} />
      )
    })
    await flushPromises()

    const userInput = tree.root.findByProps({ testID: 'login-username-input' })
    const passInput = tree.root.findByProps({ testID: 'login-password-input' })
    expect(userInput.props.value).toBe('liyan')
    expect(passInput.props.value).toBe('savedPassword9')
    expect(tree.root.findByProps({ testID: 'clear-saved-credentials-btn' })).toBeTruthy()
    act(() => tree.unmount())
  })

  it('异步加载完成前若用户已手动输入，不覆盖用户输入', async () => {
    let resolveCreds!: (val: any) => void
    ;(Keychain.getGenericPassword as unknown as { mockReturnValueOnce: (v: any) => void }).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveCreds = resolve
      })
    )

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <LoginScreen navigation={makeNav()} route={{ params: { switchRole: true } }} />
      )
    })
    await act(async () => {
      tree.root.findByProps({ testID: 'login-username-input' }).props.onChangeText('manual_user')
      tree.root.findByProps({ testID: 'login-password-input' }).props.onChangeText('manual_pass')
    })
    await act(async () => {
      resolveCreds({
        username: 'old_saved',
        password: 'old_password',
        service: SAVED_CREDENTIALS_SERVICE,
        storage: 'keychain',
      })
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(tree.root.findByProps({ testID: 'login-username-input' }).props.value).toBe('manual_user')
    expect(tree.root.findByProps({ testID: 'login-password-input' }).props.value).toBe('manual_pass')
    act(() => tree.unmount())
  })

  it('勾选时登录成功保存规范化凭据；登录失败时不保存', async () => {
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <LoginScreen navigation={makeNav()} route={{ params: { switchRole: true } }} />
      )
    })
    await flushPromises()

    await act(async () => {
      tree.root.findByProps({ testID: 'login-username-input' }).props.onChangeText('  KidName ')
      tree.root.findByProps({ testID: 'login-password-input' }).props.onChangeText('WrongPass1')
    })

    mockLogin.mockImplementationOnce(async () => {
      throw new Error('invalid_credentials')
    })
    const loginBtn = tree.root.findAll(
      (n) => typeof n.props?.onPress === 'function' && n.findAll((c) => c.props?.children === '登录').length > 0
    )[0]
    await act(async () => {
      await loginBtn.props.onPress()
    })
    expect(Keychain.setGenericPassword).not.toHaveBeenCalled()

    mockLogin.mockImplementationOnce(async () => undefined)
    await act(async () => {
      tree.root.findByProps({ testID: 'login-password-input' }).props.onChangeText('RightPass1')
    })
    await act(async () => {
      await loginBtn.props.onPress()
    })
    expect(mockLogin).toHaveBeenLastCalledWith('kidname', 'RightPass1')
    expect(Keychain.setGenericPassword).toHaveBeenCalledWith(
      'kidname',
      'RightPass1',
      expect.objectContaining({ service: SAVED_CREDENTIALS_SERVICE })
    )
    act(() => tree.unmount())
  })

  it('取消勾选时立即清除 Keychain，且登录成功后不保存', async () => {
    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <LoginScreen navigation={makeNav()} route={{ params: { switchRole: true } }} />
      )
    })
    await flushPromises()

    await act(async () => {
      tree.root.findByProps({ testID: 'remember-credentials-toggle' }).props.onPress()
    })
    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
      service: SAVED_CREDENTIALS_SERVICE,
    })

    await act(async () => {
      tree.root.findByProps({ testID: 'login-username-input' }).props.onChangeText('temp_user')
      tree.root.findByProps({ testID: 'login-password-input' }).props.onChangeText('temp_pass1')
    })
    const loginBtn = tree.root.findAll(
      (n) => typeof n.props?.onPress === 'function' && n.findAll((c) => c.props?.children === '登录').length > 0
    )[0]
    await act(async () => {
      await loginBtn.props.onPress()
    })
    expect(Keychain.setGenericPassword).not.toHaveBeenCalled()
    act(() => tree.unmount())
  })

  it('点击「清除已保存」清空输入框并清理 Keychain，点击「显示/隐藏」切换密码可见性', async () => {
    ;(Keychain.getGenericPassword as unknown as { mockResolvedValueOnce: (v: any) => void }).mockResolvedValueOnce({
      username: 'liyan',
      password: 'savedPassword9',
      service: SAVED_CREDENTIALS_SERVICE,
      storage: 'keychain',
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <LoginScreen navigation={makeNav()} route={{ params: { switchRole: true } }} />
      )
    })
    await flushPromises()

    const passBefore = tree.root.findByProps({ testID: 'login-password-input' })
    expect(passBefore.props.secureTextEntry).toBe(true)

    await act(async () => {
      tree.root.findByProps({ testID: 'toggle-password-visibility' }).props.onPress()
    })
    expect(tree.root.findByProps({ testID: 'login-password-input' }).props.secureTextEntry).toBe(false)

    await act(async () => {
      tree.root.findByProps({ testID: 'toggle-password-visibility' }).props.onPress()
    })
    expect(tree.root.findByProps({ testID: 'login-password-input' }).props.secureTextEntry).toBe(true)

    await act(async () => {
      tree.root.findByProps({ testID: 'clear-saved-credentials-btn' }).props.onPress()
    })
    await flushPromises()
    expect(Keychain.resetGenericPassword).toHaveBeenCalledWith({
      service: SAVED_CREDENTIALS_SERVICE,
    })
    expect(tree.root.findByProps({ testID: 'login-username-input' }).props.value).toBe('')
    expect(tree.root.findByProps({ testID: 'login-password-input' }).props.value).toBe('')
    act(() => tree.unmount())
  })

  it('在 Health SSO 模式下展示统一登录标识并隐藏本地注册入口，且会话过期时展示一键续登提示', async () => {
    mockAuthState.sessionExpired = true
    mockAuthProvider.mockImplementationOnce(async () => ({ provider: 'health' }))
    ;(Keychain.getGenericPassword as unknown as { mockResolvedValueOnce: (v: any) => void }).mockResolvedValueOnce({
      username: 'owner@example.test',
      password: 'savedPassword9',
      service: SAVED_CREDENTIALS_SERVICE,
      storage: 'keychain',
    })

    let tree!: renderer.ReactTestRenderer
    await act(async () => {
      tree = renderer.create(
        <LoginScreen navigation={makeNav()} route={{ params: { switchRole: true } }} />
      )
    })
    await flushPromises()

    expect(tree.root.findByProps({ testID: 'health-sso-badge' })).toBeTruthy()
    expect(tree.root.findByProps({ testID: 'health-sso-register-hint' })).toBeTruthy()
    expect(tree.root.findByProps({ testID: 'session-expired-banner' })).toBeTruthy()
    expect(tree.root.findByProps({ testID: 'login-username-input' }).props.placeholder).toContain('手机号')
    expect(
      tree.root.findAll((n) => n.props?.children === '还没有账号? 去注册 →').length
    ).toBe(0)
    act(() => tree.unmount())
  })
})
