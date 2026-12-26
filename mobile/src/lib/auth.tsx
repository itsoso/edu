/**
 * AuthContext — 管理登录态 + token 持久化.
 *
 * 启动时从 Keychain 拿 token, 调 /me 验证是否还有效.
 * 家长账号会拿到 bound_student (挂靠的孩子), 学生为 null.
 */
import React, { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { AppState } from 'react-native'
import { api, clearToken, loadToken, onUnauthorized, User, BoundStudent } from './api'
import { clearCache, setCacheOwner } from './offlineCache'

type AuthState = {
  user: User | null
  boundStudent: BoundStudent | null
  loading: boolean
  sessionExpired: boolean
  authProvider: 'local' | 'health'
  healthIssuer: string | null
  sessionExpiresAt: number | null
  login: (username: string, password: string) => Promise<void>
  register: (data: {
    role: 'student' | 'parent'
    username: string
    password: string
    display_name: string
    stage?: string
    join_code?: string
  }) => Promise<void>
  logout: () => Promise<void>
  refresh: () => Promise<void>
}

const AuthCtx = createContext<AuthState | null>(null)
const FOREGROUND_RECHECK_MS = 5 * 60 * 1000

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [boundStudent, setBoundStudent] = useState<BoundStudent | null>(null)
  const [loading, setLoading] = useState(true)
  const [sessionExpired, setSessionExpired] = useState(false)
  const [authProvider, setAuthProvider] = useState<'local' | 'health'>('local')
  const [healthIssuer, setHealthIssuer] = useState<string | null>(null)
  const [sessionExpiresAt, setSessionExpiresAt] = useState<number | null>(null)
  const userRef = useRef<User | null>(null)
  const lastVerifiedAtRef = useRef(0)

  userRef.current = user

  const applyMeMeta = useCallback(
    (r: { auth_provider?: 'local' | 'health'; health_issuer?: string; session_expires_at?: number }) => {
      if (r.auth_provider === 'health' || r.auth_provider === 'local') {
        setAuthProvider(r.auth_provider)
      }
      setHealthIssuer(r.health_issuer || null)
      setSessionExpiresAt(typeof r.session_expires_at === 'number' ? r.session_expires_at : null)
    },
    []
  )

  const expireSession = useCallback(async () => {
    await clearToken()
    setUser(null)
    setBoundStudent(null)
    setCacheOwner(null)
    setSessionExpiresAt(null)
    setSessionExpired(true)
  }, [])

  useEffect(() => {
    async function bootstrap() {
      try {
        const token = await loadToken()
        if (!token) {
          setCacheOwner(null)
          return
        }
        const r = await api.me()
        lastVerifiedAtRef.current = Date.now()
        applyMeMeta(r)
        if (!r.user) {
          await expireSession()
          return
        }
        setUser(r.user)
        setBoundStudent(r.bound_student || null)
        setCacheOwner(r.user.id)
        setSessionExpired(false)
      } catch (error) {
        await expireSession()
        console.warn('Stored login is no longer valid', error)
      } finally {
        setLoading(false)
      }
    }
    void bootstrap()
  }, [applyMeMeta, expireSession])

  // 后台运行超过 8 小时后任意接口返回 401，自动清掉过期 token 并带过期提示回到登录页
  useEffect(() => {
    return onUnauthorized(() => {
      if (!userRef.current) return
      void expireSession()
    })
  }, [expireSession])

  // 从后台回到前台超过 5 分钟时静默校验登录态，避免用户操作半天才撞到 401
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      if (state !== 'active' || !userRef.current) return
      if (Date.now() - lastVerifiedAtRef.current < FOREGROUND_RECHECK_MS) return
      void (async () => {
        try {
          const r = await api.me()
          lastVerifiedAtRef.current = Date.now()
          applyMeMeta(r)
          if (!r.user) {
            await expireSession()
          }
        } catch {
          /* 离线/切网时不强制登出，保留离线可读体验 */
        }
      })()
    })
    return () => {
      sub.remove()
    }
  }, [applyMeMeta, expireSession])

  const refresh = async () => {
    const r = await api.me()
    lastVerifiedAtRef.current = Date.now()
    applyMeMeta(r)
    if (!r.user) {
      if (userRef.current) await expireSession()
      return
    }
    setUser(r.user)
    setBoundStudent(r.bound_student || null)
    setCacheOwner(r.user.id)
    setSessionExpired(false)
  }

  const login = async (username: string, password: string) => {
    await clearCache()
    setCacheOwner(null)
    const r = await api.tokenLogin(username, password)
    const m = await api.me()
    lastVerifiedAtRef.current = Date.now()
    applyMeMeta(m)
    setUser(r.user)
    setBoundStudent(m.bound_student || null)
    setCacheOwner(r.user.id)
    setSessionExpired(false)
  }

  const register = async (data: any) => {
    await clearCache()
    setCacheOwner(null)
    const r = await api.tokenRegister(data)
    const m = await api.me()
    lastVerifiedAtRef.current = Date.now()
    applyMeMeta(m)
    setUser(r.user)
    setBoundStudent(m.bound_student || null)
    setCacheOwner(r.user.id)
    setSessionExpired(false)
  }

  const logout = async () => {
    await clearCache()
    setCacheOwner(null)
    await api.logout()
    setUser(null)
    setBoundStudent(null)
    setSessionExpiresAt(null)
    setSessionExpired(false)
  }

  return (
    <AuthCtx.Provider
      value={{
        user,
        boundStudent,
        loading,
        sessionExpired,
        authProvider,
        healthIssuer,
        sessionExpiresAt,
        login,
        register,
        logout,
        refresh,
      }}
    >
      {children}
    </AuthCtx.Provider>
  )
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthCtx)
  if (!ctx) throw new Error('useAuth must be inside <AuthProvider>')
  return ctx
}
