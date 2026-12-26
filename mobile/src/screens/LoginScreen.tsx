import React, { useEffect, useRef, useState } from 'react'
import {
  View,
  Text,
  TextInput,
  Pressable,
  StyleSheet,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
} from 'react-native'
import { SafeAreaView } from 'react-native-safe-area-context'
import { api } from '../lib/api'
import { useAuth } from '../lib/auth'
import { colors } from '../lib/theme'
import { useResponsive } from '../lib/responsive'
import {
  loadDeskDeviceRole,
  saveDeskDeviceRole,
} from '../lib/deskDeviceRole'
import {
  clearRememberedCredentials,
  loadRememberedCredentials,
  saveRememberedCredentials,
} from '../lib/savedCredentials'

export default function LoginScreen({ navigation, route }: any) {
  const { login, sessionExpired = false } = useAuth()
  const { hPadding, maxContent } = useResponsive()
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [rememberCredentials, setRememberCredentials] = useState(true)
  const [hasSavedCredentials, setHasSavedCredentials] = useState(false)
  const [showPassword, setShowPassword] = useState(false)
  const [authProvider, setAuthProvider] = useState<'local' | 'health' | null>(null)
  const [busy, setBusy] = useState(false)
  const [savedRole, setSavedRole] = useState<'observatory' | 'camera' | null>(null)
  const userEditedRef = useRef(false)

  const skipAutoCam = Boolean(route?.params?.switchRole)

  useEffect(() => {
    let active = true
    if (typeof api?.authProvider === 'function') {
      void api
        .authProvider()
        .then((res) => {
          if (active && (res?.provider === 'health' || res?.provider === 'local')) {
            setAuthProvider(res.provider)
          }
        })
        .catch(() => {
          /* 离线/测试环境静默回退默认文案 */
        })
    }
    return () => {
      active = false
    }
  }, [])

  useEffect(() => {
    let active = true
    void loadDeskDeviceRole().then((role) => {
      if (!active) return
      setSavedRole(role)
      if (role === 'camera' && !skipAutoCam) {
        navigation.navigate('DeskCamera')
      }
    })
    return () => {
      active = false
    }
  }, [navigation, skipAutoCam])

  useEffect(() => {
    let active = true
    void loadRememberedCredentials().then((loaded) => {
      if (!active || userEditedRef.current) return
      setRememberCredentials(loaded.remember)
      if (loaded.credentials) {
        setUsername(loaded.credentials.username)
        setPassword(loaded.credentials.password)
        setHasSavedCredentials(true)
      }
    })
    return () => {
      active = false
    }
  }, [])

  async function enterCameraRole() {
    await saveDeskDeviceRole('camera')
    setSavedRole('camera')
    navigation.navigate('DeskCamera')
  }

  function handleToggleRemember() {
    const next = !rememberCredentials
    setRememberCredentials(next)
    if (!next) {
      setHasSavedCredentials(false)
      void clearRememberedCredentials()
    }
  }

  function handleClearSaved() {
    userEditedRef.current = true
    setUsername('')
    setPassword('')
    setHasSavedCredentials(false)
    setRememberCredentials(false)
    void clearRememberedCredentials()
  }

  async function submit() {
    const normalizedUsername = username.trim().toLowerCase()
    if (!normalizedUsername || !password) {
      Alert.alert('请填写用户名和密码')
      return
    }
    setBusy(true)
    try {
      await saveDeskDeviceRole('observatory')
      await login(normalizedUsername, password)
      if (rememberCredentials) {
        await saveRememberedCredentials(normalizedUsername, password)
      } else {
        await clearRememberedCredentials()
      }
    } catch (e: any) {
      const msg = String(e.message || e)
      let friendly = msg
      if (msg.includes('invalid_credentials')) {
        friendly = '用户名或密码错误'
      } else if (
        msg.includes('Network request failed') ||
        msg.includes('Network request timed out')
      ) {
        friendly = '网络请求失败或超时：请检查系统设置中是否允许 EduMobile 使用无线局域网，或稍后重试'
      } else if (msg.includes('health_login_unavailable')) {
        friendly = '统一登录服务暂时不可用，请稍后重试'
      } else if (msg.includes('health_sso_not_configured')) {
        friendly = '统一登录尚未配置完成，请联系管理员'
      } else if (
        msg.includes('health_account_not_linked') ||
        msg.includes('health_account_not_allowed')
      ) {
        friendly = '该小气候账号尚未关联到当前学习系统'
      } else if (msg.includes('health_login_rate_limited')) {
        friendly = '尝试次数过多，请 1 分钟后再试'
      }
      Alert.alert('登录失败', friendly)
    } finally {
      setBusy(false)
    }
  }

  return (
    <SafeAreaView style={styles.container}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={{ flex: 1 }}
      >
        <ScrollView contentContainerStyle={[styles.scroll, { paddingHorizontal: hPadding }]}>
          <View style={[styles.card, maxContent ? { maxWidth: 480, alignSelf: 'center', width: '100%' } : null]}>
            <Text style={styles.title}>下一笔 · 学习系统</Text>
            <Text style={styles.subtitle}>同一个安装包，自由指定本机角色（支持 Android / iPhone / iPad）</Text>

            <View style={styles.roleSwitchRow}>
              <View style={[styles.roleCard, styles.roleCardActive]}>
                <Text style={styles.roleTitle}>📱 我是观测台</Text>
                <Text style={styles.roleDesc}>登录查看实时画面与启发引导</Text>
              </View>
              <Pressable
                onPress={() => void enterCameraRole()}
                style={({ pressed }) => [
                  styles.roleCard,
                  savedRole === 'camera' && styles.roleCardCamHint,
                  pressed && { opacity: 0.8 },
                ]}
              >
                <Text style={styles.roleTitleCam}>📷 设为摄像头</Text>
                <Text style={styles.roleDesc}>免登录 · 扫码即连观测台</Text>
              </Pressable>
            </View>

            {authProvider === 'health' ? (
              <View testID="health-sso-badge" style={styles.ssoBadge}>
                <Text style={styles.ssoBadgeText}>
                  已接入小气候 (Health) 统一登录 · 直接使用小气候账号密码
                </Text>
              </View>
            ) : null}

            {sessionExpired ? (
              <View testID="session-expired-banner" style={styles.expiredBanner}>
                <Text style={styles.expiredBannerText}>
                  {hasSavedCredentials
                    ? '登录已满 8 小时过期，账号密码已自动填入，直接点击下方「登录」即可续登。'
                    : '上次登录已过期，请重新登录以继续使用。'}
                </Text>
              </View>
            ) : null}

            <View style={styles.field}>
              <Text style={styles.label}>
                {authProvider === 'health' ? '小气候账号' : '用户名'}
              </Text>
              <TextInput
                testID="login-username-input"
                style={styles.input}
                value={username}
                onChangeText={(text) => {
                  userEditedRef.current = true
                  setUsername(text)
                }}
                placeholder={authProvider === 'health' ? '手机号 / 邮箱 / 用户名' : '例如 demo'}
                placeholderTextColor="#94a3b8"
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="username"
                textContentType="username"
              />
            </View>

            <View style={styles.field}>
              <Text style={styles.label}>密码</Text>
              <View style={styles.passwordRow}>
                <TextInput
                  testID="login-password-input"
                  style={styles.passwordInput}
                  value={password}
                  onChangeText={(text) => {
                    userEditedRef.current = true
                    setPassword(text)
                  }}
                  placeholder="≥ 6 位"
                  placeholderTextColor="#94a3b8"
                  secureTextEntry={!showPassword}
                  autoComplete="password"
                  textContentType="password"
                />
                <Pressable
                  testID="toggle-password-visibility"
                  onPress={() => setShowPassword((prev) => !prev)}
                  hitSlop={8}
                  style={styles.visibilityBtn}
                >
                  <Text style={styles.visibilityBtnText}>
                    {showPassword ? '隐藏' : '显示'}
                  </Text>
                </Pressable>
              </View>
            </View>

            <View style={styles.rememberRow}>
              <Pressable
                testID="remember-credentials-toggle"
                accessibilityRole="checkbox"
                accessibilityState={{ checked: rememberCredentials }}
                onPress={handleToggleRemember}
                hitSlop={6}
                style={styles.rememberToggle}
              >
                <View
                  style={[
                    styles.checkbox,
                    rememberCredentials && styles.checkboxChecked,
                  ]}
                >
                  {rememberCredentials ? (
                    <Text style={styles.checkboxTick}>✓</Text>
                  ) : null}
                </View>
                <Text style={styles.rememberLabel}>记住用户名和密码</Text>
              </Pressable>

              {hasSavedCredentials ? (
                <Pressable
                  testID="clear-saved-credentials-btn"
                  onPress={handleClearSaved}
                  hitSlop={6}
                >
                  <Text style={styles.clearSavedText}>清除已保存</Text>
                </Pressable>
              ) : null}
            </View>

            <Pressable
              style={({ pressed }) => [
                styles.primaryButton,
                pressed && { opacity: 0.85 },
                busy && { opacity: 0.5 },
              ]}
              onPress={submit}
              disabled={busy}
            >
              <Text style={styles.primaryButtonText}>
                {busy ? '登录中...' : '登录'}
              </Text>
            </Pressable>

            {authProvider === 'health' ? (
              <Text testID="health-sso-register-hint" style={styles.ssoHintText}>
                统一登录模式不支持本地注册，请使用已关联的小气候账号登录
              </Text>
            ) : (
              <Pressable onPress={() => navigation.navigate('Register')}>
                <Text style={styles.secondaryLink}>还没有账号? 去注册 →</Text>
              </Pressable>
            )}

            <Pressable
              onPress={() => void enterCameraRole()}
              style={styles.deskCamBtn}
            >
              <Text style={styles.deskCamBtnText}>
                📷 将本机指定为「下一笔」摄像头观察眼（免登录，支持 Android / iPhone）
              </Text>
            </Pressable>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  )
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.bg },
  scroll: {
    flexGrow: 1,
    justifyContent: 'center',
    padding: 24,
  },
  card: {
    backgroundColor: '#fff',
    borderRadius: 16,
    padding: 28,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.06,
    shadowRadius: 12,
    elevation: 4,
  },
  title: {
    fontSize: 28,
    fontWeight: '700',
    color: colors.brand,
    textAlign: 'center',
  },
  subtitle: {
    fontSize: 13,
    color: colors.slate500,
    textAlign: 'center',
    marginTop: 6,
    marginBottom: 16,
  },
  roleSwitchRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: 18,
  },
  roleCard: {
    flex: 1,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    backgroundColor: '#f8fafc',
    padding: 10,
    gap: 4,
  },
  roleCardActive: {
    borderColor: colors.brand,
    backgroundColor: '#ecfdf5',
  },
  roleCardCamHint: {
    borderColor: '#0f766e',
    backgroundColor: '#f0fdfa',
  },
  roleTitle: {
    fontSize: 13,
    fontWeight: '700',
    color: colors.brand,
  },
  roleTitleCam: {
    fontSize: 13,
    fontWeight: '700',
    color: '#0f5132',
  },
  roleDesc: {
    fontSize: 11,
    color: colors.slate500,
    lineHeight: 15,
  },
  field: { marginBottom: 16 },
  label: {
    fontSize: 14,
    fontWeight: '500',
    color: colors.slate700,
    marginBottom: 6,
  },
  input: {
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 12,
    fontSize: 16,
    color: colors.slate900,
  },
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.border,
    borderRadius: 8,
  },
  passwordInput: {
    flex: 1,
    paddingHorizontal: 12,
    paddingVertical: 12,
    fontSize: 16,
    color: colors.slate900,
  },
  visibilityBtn: {
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  visibilityBtnText: {
    fontSize: 13,
    fontWeight: '600',
    color: colors.brand,
  },
  rememberRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 14,
  },
  rememberToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1.5,
    borderColor: '#94a3b8',
    backgroundColor: '#fff',
    alignItems: 'center',
    justifyContent: 'center',
  },
  checkboxChecked: {
    borderColor: colors.brand,
    backgroundColor: colors.brand,
  },
  checkboxTick: {
    color: '#fff',
    fontSize: 12,
    fontWeight: '700',
    lineHeight: 14,
  },
  rememberLabel: {
    fontSize: 13,
    color: colors.slate700,
  },
  clearSavedText: {
    fontSize: 12,
    fontWeight: '600',
    color: '#dc2626',
  },
  primaryButton: {
    backgroundColor: colors.brand,
    borderRadius: 8,
    paddingVertical: 14,
    alignItems: 'center',
    marginTop: 8,
  },
  primaryButtonText: {
    color: '#fff',
    fontSize: 16,
    fontWeight: '600',
  },
  secondaryLink: {
    textAlign: 'center',
    color: colors.brand,
    marginTop: 16,
    fontSize: 14,
  },
  ssoBadge: {
    backgroundColor: '#eef2ff',
    borderWidth: 1,
    borderColor: '#c7d2fe',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 8,
    marginBottom: 14,
  },
  ssoBadgeText: {
    color: '#3730a3',
    fontSize: 12,
    fontWeight: '600',
    textAlign: 'center',
  },
  expiredBanner: {
    backgroundColor: '#fffbeb',
    borderWidth: 1,
    borderColor: '#fde68a',
    borderRadius: 10,
    paddingHorizontal: 12,
    paddingVertical: 9,
    marginBottom: 14,
  },
  expiredBannerText: {
    color: '#92400e',
    fontSize: 12,
    lineHeight: 17,
  },
  ssoHintText: {
    textAlign: 'center',
    color: colors.slate500,
    marginTop: 14,
    fontSize: 12,
    lineHeight: 17,
  },
  deskCamBtn: {
    marginTop: 20,
    borderWidth: 1,
    borderColor: '#cbd5e1',
    borderRadius: 10,
    paddingVertical: 11,
    paddingHorizontal: 12,
    backgroundColor: '#f8fafc',
    alignItems: 'center',
  },
  deskCamBtnText: {
    color: '#0f5132',
    fontSize: 13,
    fontWeight: '600',
  },
})
