import React, { Component, type ErrorInfo, type ReactNode } from 'react'
import { recordErrorBreadcrumb } from '../lib/devFeedbackContext'

export function isChunkLoadError(error: unknown): boolean {
  const msg = error instanceof Error ? `${error.name} ${error.message}` : String(error ?? '')
  return /ChunkLoadError|Loading chunk \d+ failed|Failed to fetch dynamically imported module|Importing a module script failed|error loading dynamically imported module/i.test(
    msg
  )
}

interface Props {
  children: ReactNode
  onReload?: () => void
  onGoHome?: () => void
}

interface State {
  error: Error | null
  resetKey: number
}

export default class ErrorBoundary extends Component<Props, State> {
  state: State = {
    error: null,
    resetKey: 0,
  }

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('[Edu ErrorBoundary]', error, info.componentStack)
    recordErrorBreadcrumb({
      name: error?.name || 'ReactError',
      message: error?.message || String(error || 'Unknown render error'),
      route: typeof window !== 'undefined' ? window.location.pathname : undefined,
      code: isChunkLoadError(error) ? 'chunk_load_error' : 'react_error_boundary',
    })
  }

  handleRetry = () => {
    this.setState((prev) => ({ error: null, resetKey: prev.resetKey + 1 }))
  }

  handleReload = () => {
    if (this.props.onReload) {
      this.props.onReload()
      return
    }
    window.location.reload()
  }

  handleGoHome = () => {
    if (this.props.onGoHome) {
      this.props.onGoHome()
      return
    }
    window.location.assign('/')
  }

  render() {
    const { error, resetKey } = this.state
    if (!error) {
      return <React.Fragment key={resetKey}>{this.props.children}</React.Fragment>
    }

    const chunkError = isChunkLoadError(error)

    return (
      <div
        role="alert"
        className="min-h-screen bg-slate-50 flex items-center justify-center p-6"
      >
        <div className="w-full max-w-md rounded-2xl border border-slate-200 bg-white p-6 shadow-sm space-y-4">
          <div className="flex items-start gap-3">
            <div className="text-2xl leading-none select-none" aria-hidden="true">
              {chunkError ? '🔄' : '🛡️'}
            </div>
            <div className="space-y-1 min-w-0">
              <h1 className="text-base font-semibold text-slate-900">
                {chunkError ? '页面已更新到新版本' : '页面遇到了一点小状况'}
              </h1>
              <p className="text-sm text-slate-600 leading-relaxed">
                {chunkError
                  ? '系统刚刚发布了新版本，当前标签页引用的旧页面分片已失效。刷新页面即可加载最新版，你的学习数据不会丢失。'
                  : '刚才的界面渲染出现异常，已被安全拦截。你可以重试当前页面、刷新浏览器或返回首页继续学习。'}
              </p>
            </div>
          </div>

          {error.message ? (
            <div className="rounded-lg bg-slate-50 border border-slate-200 px-3 py-2 text-xs text-slate-500 font-mono break-all">
              {error.message}
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2 pt-1">
            {chunkError ? (
              <>
                <button
                  type="button"
                  onClick={this.handleReload}
                  className="px-4 py-2 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-medium transition-colors"
                >
                  刷新加载最新版
                </button>
                <button
                  type="button"
                  onClick={this.handleRetry}
                  className="px-4 py-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-medium transition-colors"
                >
                  重试
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  onClick={this.handleRetry}
                  className="px-4 py-2 rounded-lg bg-brand-600 hover:bg-brand-700 text-white text-sm font-medium transition-colors"
                >
                  重试
                </button>
                <button
                  type="button"
                  onClick={this.handleReload}
                  className="px-4 py-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-700 text-sm font-medium transition-colors"
                >
                  刷新页面
                </button>
              </>
            )}
            <button
              type="button"
              onClick={this.handleGoHome}
              className="px-4 py-2 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-600 text-sm transition-colors"
            >
              返回首页
            </button>
          </div>
        </div>
      </div>
    )
  }
}
