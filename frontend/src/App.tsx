import { lazy, Suspense, useEffect, useMemo, useState } from 'react'
import { NavLink, Route, Routes, Navigate, useLocation } from 'react-router-dom'
import clsx from 'clsx'
import { useAuth } from './auth'
import { sanitizeNextPath } from './healthAuth'
import { useIsDesktop } from './hooks/useMediaQuery'
import { useInstallPrompt } from './hooks/useInstallPrompt'
import { api } from './api'
import signals from './lib/signals'
import { recordErrorBreadcrumb } from './lib/devFeedbackContext'

// Login / Register 保持同步加载, Dashboard 及重型功能页按需懒加载, 保证 /login 与 /desk/camera 首屏最小最快
import Login from './pages/Login'
import Register from './pages/Register'
import { PrivacyPage, SupportPage } from './pages/Legal'
import DevFeedbackDrawer from './components/DevFeedbackDrawer'

const Dashboard = lazy(() => import('./pages/Dashboard'))
const AgentChat = lazy(() => import('./pages/AgentChat'))

// 其余页面按需加载 (Recharts / ReactMarkdown 等大依赖会被拆到独立 chunk)
const Trends = lazy(() => import('./pages/Trends'))
const Explore = lazy(() => import('./pages/Explore'))
const GrowthHome = lazy(() => import('./pages/GrowthHome'))
const MyHome = lazy(() => import('./pages/MyHome'))
const Plan = lazy(() => import('./pages/Plan'))
const ErrorBook = lazy(() => import('./pages/ErrorBook'))
const Methods = lazy(() => import('./pages/Methods'))
const Analysis = lazy(() => import('./pages/Analysis'))
const Scan = lazy(() => import('./pages/Scan'))
const Practice = lazy(() => import('./pages/Practice'))
const Insights = lazy(() => import('./pages/Insights'))
const Reports = lazy(() => import('./pages/Reports'))
const Coach = lazy(() => import('./pages/Coach'))
const Settings = lazy(() => import('./pages/Settings'))
const Journal = lazy(() => import('./pages/Journal'))
const Essays = lazy(() => import('./pages/Essays'))
const Feynman = lazy(() => import('./pages/Feynman'))
const FeynmanHistory = lazy(() => import('./pages/FeynmanHistory'))
const FeynmanNew = lazy(() => import('./pages/FeynmanNew'))
const Schedule = lazy(() => import('./pages/Schedule'))
const Assignments = lazy(() => import('./pages/Assignments'))
const Desk = lazy(() => import('./pages/Desk'))
const DeskCamera = lazy(() => import('./pages/DeskCamera'))

const navItems = [
  { to: '/agent', label: '问小趋势', icon: '✨' },
  { to: '/', label: '今日', icon: '🏠', end: true },
  { to: '/explore', label: '探索实验室', icon: '🔬' },
  { to: '/growth', label: '成长', icon: '📈' },
  { to: '/me', label: '我的', icon: '🕊️' },
  { to: '/assignments', label: '任务', icon: '📋' },
  { to: '/mistakes', label: '错题本', icon: '📓' },
  { to: '/essays', label: '作文', icon: '📝' },
  { to: '/scan', label: '扫试卷', icon: '📸' },
  { to: '/desk', label: '下一笔', icon: '🖋️' },
  { to: '/practice', label: '训练', icon: '🏋️' },
  { to: '/trends', label: '成绩趋势', icon: '📈' },
  { to: '/plan', label: '计划', icon: '📅' },
  { to: '/schedule', label: '课程表', icon: '🗓️' },
  { to: '/insights', label: '看见自己', icon: '🪞' },
  { to: '/feynman-history', label: '你讲过的', icon: '🎓' },
  { to: '/coach', label: '周日复盘', icon: '📅' },
  { to: '/reports', label: '月度复盘', icon: '🧠' },
  { to: '/methods', label: '方法卡', icon: '🎯' },
  { to: '/analysis', label: '分析', icon: '📄' },
  { to: '/settings', label: '设置', icon: '⚙️' },
]

const primaryNavItems = ['/agent', '/', '/mistakes', '/practice', '/me']

export default function App() {
  const { user, loading } = useAuth()

  // 用户登录后启动 signals 会话; 接入 visibility / unload 钩子.
  useEffect(() => {
    if (!user) return
    let active = true
    void (async () => {
      await signals.refreshSettings()
      if (!active) return
      signals.startSession({ platform: 'web' })
    })()

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        signals.flushNow()
      }
    }
    const onBeforeUnload = () => {
      signals.endSession(true)
    }
    const onWindowError = (ev: ErrorEvent) => {
      recordErrorBreadcrumb({
        name: ev.error?.name || 'WindowError',
        message: ev.message || String(ev.error || 'Runtime error'),
        route: window.location.pathname,
        code: 'window_error',
      })
    }
    const onUnhandledRejection = (ev: PromiseRejectionEvent) => {
      const reason = ev.reason
      recordErrorBreadcrumb({
        name: reason instanceof Error ? reason.name : 'UnhandledRejection',
        message: reason instanceof Error ? reason.message : String(reason || 'Promise rejected'),
        route: window.location.pathname,
        code: 'unhandled_rejection',
      })
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('beforeunload', onBeforeUnload)
    window.addEventListener('error', onWindowError)
    window.addEventListener('unhandledrejection', onUnhandledRejection)
    return () => {
      active = false
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('beforeunload', onBeforeUnload)
      window.removeEventListener('error', onWindowError)
      window.removeEventListener('unhandledrejection', onUnhandledRejection)
    }
  }, [user?.id])

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center text-slate-500">
        加载中...
      </div>
    )
  }
  return (
    <Routes>
      <Route path="/login" element={<PublicOnly><Login /></PublicOnly>} />
      <Route path="/register" element={<PublicOnly><Register /></PublicOnly>} />
      <Route path="/privacy" element={<PrivacyPage />} />
      <Route path="/support" element={<SupportPage />} />
      <Route
        path="/desk"
        element={
          <Protected>
            <Suspense fallback={<PageLoading />}>
              <Desk />
            </Suspense>
          </Protected>
        }
      />
      <Route
        path="/desk/camera"
        element={
          <Suspense fallback={<PageLoading />}>
            <DeskCamera />
          </Suspense>
        }
      />
      <Route path="/*" element={<Protected><Shell /></Protected>} />
    </Routes>
  )
}

function Protected({ children }: { children: JSX.Element }) {
  const { user, sessionExpired } = useAuth()
  const location = useLocation()
  if (!user) return <Navigate to="/login" replace state={{ from: location, sessionExpired }} />
  return (
    <>
      <SessionExpiryNotice />
      {children}
    </>
  )
}

function SessionExpiryNotice() {
  const { authProvider, sessionExpiresAt, refresh } = useAuth()
  const location = useLocation()
  const [nowSec, setNowSec] = useState(() => Math.floor(Date.now() / 1000))
  const [dismissedExp, setDismissedExp] = useState<number | null>(null)

  useEffect(() => {
    if (authProvider !== 'health' || !sessionExpiresAt) return
    setNowSec(Math.floor(Date.now() / 1000))
    const timer = window.setInterval(() => {
      setNowSec(Math.floor(Date.now() / 1000))
    }, 30_000)
    return () => window.clearInterval(timer)
  }, [authProvider, sessionExpiresAt])

  const remainingSec = sessionExpiresAt ? sessionExpiresAt - nowSec : null

  useEffect(() => {
    if (authProvider === 'health' && remainingSec !== null && remainingSec <= 0 && typeof refresh === 'function') {
      void refresh()
    }
  }, [authProvider, remainingSec, refresh])

  if (
    authProvider !== 'health' ||
    !sessionExpiresAt ||
    remainingSec === null ||
    remainingSec <= 0 ||
    remainingSec > 30 * 60 ||
    dismissedExp === sessionExpiresAt
  ) {
    return null
  }

  const mins = Math.max(1, Math.ceil(remainingSec / 60))
  const currentPath = sanitizeNextPath(`${location.pathname}${location.search || ''}`)
  const renewHref =
    currentPath !== '/'
      ? `/api/auth/health/start?next=${encodeURIComponent(currentPath)}`
      : '/api/auth/health/start'

  return (
    <div
      role="status"
      className="sticky top-0 z-40 border-b border-amber-200 bg-amber-50/95 px-4 py-2 text-xs text-amber-900 backdrop-blur"
    >
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2">
        <span>本次 Health 登录将在约 {mins} 分钟后到期，续期后将自动回到当前页面。</span>
        <div className="flex items-center gap-2">
          <a
            href={renewHref}
            className="rounded-full bg-amber-600 px-3 py-1 font-medium text-white transition hover:bg-amber-700"
          >
            一键续期
          </a>
          <button
            type="button"
            aria-label="稍后提醒"
            onClick={() => setDismissedExp(sessionExpiresAt)}
            className="rounded-full px-2 py-1 text-amber-700 hover:bg-amber-100"
          >
            ✕
          </button>
        </div>
      </div>
    </div>
  )
}

function PublicOnly({ children }: { children: JSX.Element }) {
  const { user } = useAuth()
  const location = useLocation()
  if (user) {
    const state = location.state as { from?: { pathname?: string; search?: string } } | null
    const target = state?.from?.pathname
      ? sanitizeNextPath(`${state.from.pathname}${state.from.search || ''}`)
      : '/'
    return <Navigate to={target} replace />
  }
  return children
}

function PageLoading() {
  return (
    <div className="flex items-center justify-center py-20 text-sm text-slate-400">
      <span className="animate-pulse">加载中...</span>
    </div>
  )
}

function Shell() {
  const { user, boundStudent, logout, authProvider, healthIssuer } = useAuth()
  const isDesktop = useIsDesktop()
  const location = useLocation()
  const [menuOpen, setMenuOpen] = useState(false)
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const [feedbackAttentionCount, setFeedbackAttentionCount] = useState(0)
  const installPrompt = useInstallPrompt()

  useEffect(() => {
    if (!user?.id || typeof api.agentBootstrap !== 'function') return
    let active = true
    const syncAttention = () => {
      void api
        .agentBootstrap()
        .then((boot) => {
          if (active) {
            setFeedbackAttentionCount(boot.feedback_attention?.discussing_count || 0)
          }
        })
        .catch(() => {})
    }
    syncAttention()
    const onVisibility = () => {
      if (document.visibilityState === 'visible') syncAttention()
    }
    const onCustom = (ev: Event) => {
      const count = (ev as CustomEvent<{ count?: number }>).detail?.count
      if (typeof count === 'number') setFeedbackAttentionCount(count)
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('edu:feedback-attention', onCustom)
    return () => {
      active = false
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('edu:feedback-attention', onCustom)
    }
  }, [user?.id])

  const primaryItems = useMemo(
    () => navItems.filter((item) => primaryNavItems.includes(item.to)),
    []
  )
  const secondaryItems = useMemo(
    () => navItems.filter((item) => !primaryNavItems.includes(item.to)),
    []
  )

  const userLabel = user?.role === 'student'
    ? `${user.display_name} · ${user.stage || '-'}`
    : `家长视图 · ${boundStudent?.display_name || '-'}`

  return (
    <div className="app-shell min-h-screen bg-slate-50 text-slate-900">
      {!isDesktop && (
        <header className="mobile-topbar sticky top-0 z-30 border-b border-slate-200 bg-white/92 backdrop-blur">
          <div className="mx-auto flex max-w-5xl items-center justify-between gap-3 px-4 py-3">
            <div className="min-w-0">
              <div className="text-lg font-bold text-brand-700">小趋势</div>
              <div className="truncate text-xs text-slate-500">{userLabel}</div>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setFeedbackOpen(true)}
                className="relative inline-flex min-h-10 items-center justify-center rounded-full border border-[#D79358]/50 bg-[#FFFBF5] px-3 text-xs font-medium text-[#9A5D24]"
              >
                ✎ 反馈
                {feedbackAttentionCount > 0 && (
                  <span className="ml-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#D79358] px-1 text-[10px] font-bold text-white">
                    {feedbackAttentionCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setMenuOpen((open) => !open)}
                className="inline-flex min-h-11 items-center justify-center rounded-full border border-slate-200 px-4 text-sm font-medium text-slate-700 shadow-sm"
                aria-expanded={menuOpen}
                aria-controls="mobile-more-panel"
              >
                更多
              </button>
            </div>
          </div>
          {installPrompt.visible && (
            <div className="border-t border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900">
              <div className="mx-auto flex max-w-5xl flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <div>{installPrompt.message}</div>
                {installPrompt.actionLabel && installPrompt.onAction && (
                  <button
                    type="button"
                    onClick={installPrompt.onAction}
                    className="inline-flex min-h-11 items-center justify-center rounded-full bg-amber-500 px-4 font-medium text-white"
                  >
                    {installPrompt.actionLabel}
                  </button>
                )}
              </div>
            </div>
          )}
        </header>
      )}

      <div className="mx-auto flex min-h-screen max-w-7xl flex-col md:flex-row">
        {isDesktop && (
          <aside className="md:sticky md:top-0 md:flex md:min-h-screen md:w-60 md:flex-col md:border-r md:border-slate-200 md:bg-white">
            <div className="px-5 py-5 border-b border-slate-200">
              <div className="text-lg font-bold text-brand-700">小趋势</div>
              <div className="text-xs text-slate-500 mt-0.5">{userLabel}</div>
            </div>
            <div className="flex-1 overflow-y-auto py-3">
              <nav aria-label="主导航" className="flex flex-col">
                {primaryItems.map((item) => (
                  <ShellNavLink
                    key={item.to}
                    item={item}
                    desktop
                    badge={item.to === '/agent' ? feedbackAttentionCount : 0}
                  />
                ))}
              </nav>
              <div className="px-5 pt-4 pb-2 text-[11px] font-semibold uppercase tracking-[0.2em] text-slate-400">
                更多功能
              </div>
              <nav aria-label="更多功能" className="flex flex-col">
                {secondaryItems.map((item) => (
                  <ShellNavLink key={item.to} item={item} desktop />
                ))}
              </nav>
            </div>
            <div className="px-5 py-3 border-t border-slate-200 space-y-2">
              <button
                type="button"
                onClick={() => setFeedbackOpen(true)}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-[#D79358]/50 bg-[#FFFBF5] px-4 py-2.5 text-center text-xs font-medium text-[#9A5D24] transition hover:bg-[#FFF3E3]"
              >
                <span>✎ 产品反馈 / 提想法</span>
                {feedbackAttentionCount > 0 && (
                  <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#D79358] px-1 text-[10px] font-bold text-white">
                    {feedbackAttentionCount}
                  </span>
                )}
              </button>
              {authProvider === 'health' && healthIssuer && (
                <a
                  href={healthIssuer}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="block w-full rounded-xl border border-indigo-200 bg-indigo-50/60 px-4 py-2.5 text-center text-xs font-medium text-indigo-700 transition hover:bg-indigo-100"
                >
                  前往小气候 (Health) ↗
                </a>
              )}
              <button
                onClick={logout}
                className="w-full rounded-xl border border-slate-200 px-4 py-3 text-sm text-slate-600 transition hover:border-red-200 hover:text-red-600"
              >
                退出登录
              </button>
            </div>
          </aside>
        )}

        <main className="main-shell flex-1 px-4 py-4 md:px-8 md:py-8">
          {!isDesktop && menuOpen && (
            <div className="mb-4 rounded-3xl border border-slate-200 bg-white p-3 shadow-lg" id="mobile-more-panel">
              <div className="mb-2 px-2 text-xs font-semibold uppercase tracking-[0.2em] text-slate-400">
                更多功能
              </div>
              <nav aria-label="更多功能" className="grid grid-cols-2 gap-2">
                {secondaryItems.map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    end={item.end}
                    onClick={() => setMenuOpen(false)}
                    className={({ isActive }) =>
                      clsx(
                        'flex min-h-16 flex-col justify-center rounded-2xl border px-3 py-3 text-left text-sm',
                        isActive
                          ? 'border-brand-300 bg-brand-50 text-brand-700'
                          : 'border-slate-200 bg-slate-50 text-slate-700'
                      )
                    }
                  >
                    <span className="text-lg">{item.icon}</span>
                    <span className="mt-1 font-medium">{item.label}</span>
                  </NavLink>
                ))}
              </nav>
              {authProvider === 'health' && healthIssuer && (
                <a
                  href={healthIssuer}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="mt-3 flex min-h-11 w-full items-center justify-center rounded-2xl border border-indigo-200 bg-indigo-50 px-4 text-sm font-medium text-indigo-700"
                >
                  前往小气候 (Health) ↗
                </a>
              )}
              <button
                onClick={logout}
                className="mt-3 flex min-h-12 w-full items-center justify-center rounded-2xl border border-red-200 bg-red-50 px-4 text-sm font-medium text-red-600"
              >
                退出登录
              </button>
            </div>
          )}

          <Suspense fallback={<PageLoading />}>
            <Routes>
              <Route path="/" element={<Dashboard />} />
              <Route path="/agent" element={<AgentChat />} />
            <Route path="/explore" element={<Explore />} />
            <Route path="/growth" element={<GrowthHome />} />
            <Route path="/me" element={<MyHome />} />
            <Route path="/trends" element={<Trends />} />
            <Route path="/plan" element={<Plan />} />
            <Route path="/essays" element={<Essays />} />
            <Route path="/scan" element={<Scan />} />
            <Route path="/mistakes" element={<ErrorBook />} />
            <Route path="/practice" element={<Practice />} />
            <Route path="/insights" element={<Insights />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/coach" element={<Coach />} />
            <Route path="/methods" element={<Methods />} />
            <Route path="/analysis" element={<Analysis />} />
            <Route path="/settings" element={<Settings />} />
            <Route path="/journal" element={<Journal />} />
            <Route path="/feynman" element={<Feynman />} />
            <Route path="/feynman/new" element={<FeynmanNew />} />
            <Route path="/feynman/:id" element={<Feynman />} />
            <Route path="/feynman-history" element={<FeynmanHistory />} />
            <Route path="/schedule" element={<Schedule />} />
            <Route path="/assignments" element={<Assignments />} />
              <Route path="*" element={<Navigate to="/" />} />
            </Routes>
          </Suspense>
        </main>
      </div>

      {!isDesktop && (
        <>
          {menuOpen && (
            <button
              type="button"
              aria-label="关闭更多菜单"
              className="fixed inset-0 z-20 bg-slate-900/20"
              onClick={() => setMenuOpen(false)}
            />
          )}
          <nav
            aria-label="主导航"
            className="mobile-bottom-nav fixed inset-x-0 bottom-0 z-30 border-t border-slate-200 bg-white/96 backdrop-blur"
          >
            <div className="mx-auto grid max-w-5xl grid-cols-6 gap-1 px-2 py-2">
              {primaryItems.map((item) => (
                <ShellNavLink
                  key={item.to}
                  item={item}
                  compact
                  badge={item.to === '/agent' ? feedbackAttentionCount : 0}
                  onNavigate={() => setMenuOpen(false)}
                />
              ))}
              <button
                type="button"
                onClick={() => setMenuOpen((open) => !open)}
                className={clsx(
                  'flex min-h-14 flex-col items-center justify-center rounded-2xl text-[11px] font-medium',
                  menuOpen || secondaryItems.some((item) => item.to === location.pathname)
                    ? 'bg-brand-50 text-brand-700'
                    : 'text-slate-500'
                )}
              >
                <span className="text-lg leading-none">☰</span>
                <span className="mt-1">更多</span>
              </button>
            </div>
          </nav>
        </>
      )}
      <DevFeedbackDrawer open={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
    </div>
  )
}

function ShellNavLink({
  item,
  desktop = false,
  compact = false,
  badge = 0,
  onNavigate,
}: {
  item: { to: string; label: string; icon: string; end?: boolean }
  desktop?: boolean
  compact?: boolean
  badge?: number
  onNavigate?: () => void
}) {
  return (
    <NavLink
      to={item.to}
      end={item.end}
      onClick={onNavigate}
      className={({ isActive }) =>
        clsx(
          compact
            ? 'relative flex min-h-14 flex-col items-center justify-center rounded-2xl text-[11px] font-medium'
            : 'flex items-center gap-3 px-5 py-3 text-sm whitespace-nowrap transition',
          compact
            ? isActive
              ? 'bg-brand-50 text-brand-700'
              : 'text-slate-500'
            : isActive
              ? desktop
                ? 'border-l-4 border-brand-600 bg-brand-50 font-semibold text-brand-700'
                : 'border-b-2 border-brand-600 bg-brand-50 font-semibold text-brand-700'
              : 'text-slate-600 hover:bg-brand-50'
        )
      }
    >
      <span className={compact ? 'text-lg leading-none' : ''}>{item.icon}</span>
      <span>{item.label}</span>
      {badge > 0 && (
        <span
          className={
            compact
              ? 'absolute right-2 top-1.5 inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#D79358] px-1 text-[9px] font-bold text-white'
              : 'ml-auto inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[#D79358] px-1 text-[10px] font-bold text-white'
          }
        >
          {badge}
        </span>
      )}
    </NavLink>
  )
}
