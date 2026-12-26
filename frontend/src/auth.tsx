import { createContext, useCallback, useContext, useEffect, useRef, useState, ReactNode } from 'react'
import { api, onUnauthorized, User } from './api'

type BoundStudent = { id: number; display_name: string; stage: string | null } | null

type AuthState = {
  user: User | null
  boundStudent: BoundStudent
  loading: boolean
  sessionExpired: boolean
  authProvider: 'local' | 'health'
  healthIssuer: string | null
  sessionExpiresAt: number | null
  refresh: () => Promise<void>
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
}

const AuthCtx = createContext<AuthState | null>(null)

const AUTH_CHANNEL_NAME = 'edu-auth-sync'
const SIGNED_OUT_RESYNC_MS = 2_000
const SIGNED_IN_RESYNC_MS = 5 * 60 * 1000

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [boundStudent, setBoundStudent] = useState<BoundStudent>(null)
  const [loading, setLoading] = useState(true)
  const [sessionExpired, setSessionExpired] = useState(false)
  const [authProvider, setAuthProvider] = useState<'local' | 'health'>('local')
  const [healthIssuer, setHealthIssuer] = useState<string | null>(null)
  const [sessionExpiresAt, setSessionExpiresAt] = useState<number | null>(null)
  const userRef = useRef<User | null>(null)
  const lastCheckAtRef = useRef(0)
  const refreshingRef = useRef(false)
  const channelRef = useRef<BroadcastChannel | null>(null)

  userRef.current = user

  const refresh = useCallback(async () => {
    if (refreshingRef.current) return
    refreshingRef.current = true
    const hadUser = Boolean(userRef.current)
    try {
      const res = await api.me()
      lastCheckAtRef.current = Date.now()
      if (res.auth_provider === 'health' || res.auth_provider === 'local') {
        setAuthProvider(res.auth_provider)
      }
      setUser(res.user)
      setBoundStudent(res.bound_student || null)
      setHealthIssuer(res.health_issuer || null)
      setSessionExpiresAt(typeof res.session_expires_at === 'number' ? res.session_expires_at : null)
      if (res.user) {
        setSessionExpired(false)
      } else if (hadUser) {
        setSessionExpired(true)
      }
    } catch {
      // 网络短暂波动时保留当前前端态，仅在首次引导时结束 loading
      if (!hadUser) {
        setUser(null)
        setBoundStudent(null)
        setHealthIssuer(null)
        setSessionExpiresAt(null)
      }
    } finally {
      refreshingRef.current = false
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    void refresh()
  }, [refresh])

  // 任意业务接口返回 401 时立即切回登录态并标记过期，保留当前页面路径供重新验证后自动回跳
  useEffect(() => {
    return onUnauthorized(() => {
      if (!userRef.current) return
      setUser(null)
      setBoundStudent(null)
      setSessionExpiresAt(null)
      setSessionExpired(true)
    })
  }, [])

  // 跨标签页同步退出/登录 + 返回页面时静默复核登录态
  useEffect(() => {
    if (typeof BroadcastChannel !== 'undefined') {
      try {
        const ch = new BroadcastChannel(AUTH_CHANNEL_NAME)
        channelRef.current = ch
        ch.onmessage = (event) => {
          const type = event?.data?.type
          if (type === 'logout') {
            setUser(null)
            setBoundStudent(null)
            setSessionExpiresAt(null)
            setSessionExpired(false)
          } else if (type === 'login') {
            void refresh()
          }
        }
      } catch {
        channelRef.current = null
      }
    }

    const maybeSync = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
      const elapsed = Date.now() - lastCheckAtRef.current
      const minInterval = userRef.current ? SIGNED_IN_RESYNC_MS : SIGNED_OUT_RESYNC_MS
      if (elapsed >= minInterval) {
        void refresh()
      }
    }

    document.addEventListener('visibilitychange', maybeSync)
    window.addEventListener('focus', maybeSync)
    return () => {
      document.removeEventListener('visibilitychange', maybeSync)
      window.removeEventListener('focus', maybeSync)
      channelRef.current?.close()
      channelRef.current = null
    }
  }, [refresh])

  const login = async (username: string, password: string) => {
    await api.login(username, password)
    setSessionExpired(false)
    await refresh()
    channelRef.current?.postMessage({ type: 'login' })
  }

  const register = async (data: any) => {
    await api.register(data)
    setSessionExpired(false)
    await refresh()
    channelRef.current?.postMessage({ type: 'login' })
  }

  const logout = async () => {
    await api.logout()
    setUser(null)
    setBoundStudent(null)
    setSessionExpiresAt(null)
    setSessionExpired(false)
    channelRef.current?.postMessage({ type: 'logout' })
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
        refresh,
        login,
        register,
        logout,
      }}
    >
      {children}
    </AuthCtx.Provider>
  )
}

export function useAuth() {
  const v = useContext(AuthCtx)
  if (!v) throw new Error('useAuth must be used within AuthProvider')
  return v
}
