import { useEffect, useRef, useState } from 'react'

export type AuthProviderKind = 'local' | 'health'

const DISALLOWED_NEXT_PREFIXES = ['/api/', '/login', '/register']

const SSO_ERROR_MESSAGES: Record<string, string> = {
  retry: '本次登录确认已过期或重复提交，请重新点击下方按钮完成登录。',
  expired: '登录已满 8 小时自动退出，请点击下方按钮重新验证，完成后将自动回到原页面。',
  not_linked: '当前 Health 账号尚未关联此学习系统，请在 Health 页面切换已关联账号后重试。',
}

export function sanitizeNextPath(raw?: string | null): string {
  if (!raw) return '/'
  const value = raw.trim()
  if (
    !value ||
    value.length > 128 ||
    !value.startsWith('/') ||
    value.startsWith('//') ||
    value.includes('\\') ||
    /[\u0000-\u001f\u007f]/.test(value)
  ) {
    return '/'
  }
  const pathOnly = value.split('?')[0].split('#')[0]
  if (DISALLOWED_NEXT_PREFIXES.some((prefix) => pathOnly === prefix.replace(/\/$/, '') || pathOnly.startsWith(prefix))) {
    return '/'
  }
  return value
}

export function useLoginProvider() {
  const [provider, setProvider] = useState<AuthProviderKind | null>(null)
  const [error, setError] = useState('')
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError('')
    fetch('/api/auth/provider', { credentials: 'include', cache: 'no-store', signal: controller.signal })
      .then(async response => {
        if (!response.ok) throw new Error('登录服务暂时不可用，请刷新重试。')
        const data = await response.json()
        if (data.provider !== 'local' && data.provider !== 'health') throw new Error('登录配置无效，请联系管理员。')
        setProvider(data.provider)
      })
      .catch(cause => {
        if (!controller.signal.aborted) setError(cause instanceof Error ? cause.message : '无法获取登录方式。')
      })
    return () => controller.abort()
  }, [attempt])
  const retry = () => setAttempt((n) => n + 1)
  return { provider, error, retry }
}

export function HealthLogin({
  error = '',
  nextPath,
  ssoError = '',
  onRetry,
}: {
  error?: string
  nextPath?: string
  ssoError?: string
  onRetry?: () => void
}) {
  const [redirecting, setRedirecting] = useState(false)
  const resetTimerRef = useRef<number | null>(null)
  const safeNext = sanitizeNextPath(nextPath)
  const startHref =
    safeNext !== '/'
      ? `/api/auth/health/start?next=${encodeURIComponent(safeNext)}`
      : '/api/auth/health/start'
  const ssoMessage = ssoError ? SSO_ERROR_MESSAGES[ssoError] || SSO_ERROR_MESSAGES.retry : ''

  useEffect(() => {
    return () => {
      if (resetTimerRef.current !== null) {
        window.clearTimeout(resetTimerRef.current)
      }
    }
  }, [])

  function handleStartClick(e: React.MouseEvent<HTMLAnchorElement>) {
    if (redirecting) {
      e.preventDefault()
      return
    }
    setRedirecting(true)
    resetTimerRef.current = window.setTimeout(() => {
      setRedirecting(false)
      resetTimerRef.current = null
    }, 12000)
  }

  return (
    <main className="min-h-screen flex items-center justify-center p-4 bg-gradient-to-br from-brand-50/70 via-slate-50 to-slate-100">
      <div className="bg-white rounded-2xl shadow-lg border border-slate-200/80 w-full max-w-sm p-8 space-y-5 text-center">
        <div className="space-y-1.5">
          <h1 className="text-2xl font-bold text-brand-700">登录学习系统</h1>
          <p className="text-sm text-slate-600">使用已关联的 Health 账号登录，继续查看课表、错题和下一笔。</p>
        </div>

        {ssoMessage && !error && (
          <div
            role="alert"
            className="rounded-xl border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-left text-sm text-amber-900"
          >
            {ssoMessage}
          </div>
        )}

        {error ? (
          <div className="space-y-3">
            <p role="alert" className="rounded-xl border border-red-200 bg-red-50 px-3.5 py-2.5 text-sm text-red-700">
              {error}
            </p>
            {onRetry && (
              <button
                type="button"
                onClick={onRetry}
                className="w-full rounded-xl border border-slate-300 bg-white px-4 py-2.5 text-sm font-medium text-slate-700 transition hover:bg-slate-50"
              >
                重新检查登录服务
              </button>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            <a
              className={`block rounded-xl bg-brand-600 px-4 py-3 font-medium text-white shadow-sm transition hover:bg-brand-700 ${
                redirecting ? 'pointer-events-none opacity-70' : ''
              }`}
              href={startHref}
              aria-disabled={redirecting || undefined}
              onClick={handleStartClick}
            >
              {redirecting ? '正在前往 Health 登录…' : ssoMessage ? '重新使用 Health 登录' : '前往 Health 登录'}
            </a>
            <p className="text-xs text-slate-400">
              {safeNext !== '/' ? '在 Health 确认身份后将自动返回原页面' : '在 Health 确认身份后将自动返回学习系统'}
            </p>
          </div>
        )}
      </div>
    </main>
  )
}
