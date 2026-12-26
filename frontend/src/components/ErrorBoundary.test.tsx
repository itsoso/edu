import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import ErrorBoundary, { isChunkLoadError } from './ErrorBoundary'

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

function CrashOnce({ shouldCrash, error }: { shouldCrash: boolean; error: Error }) {
  if (shouldCrash) {
    throw error
  }
  return <div>正常内容已恢复</div>
}

describe('Web ErrorBoundary', () => {
  it('recognizes stale lazy-chunk import errors', () => {
    expect(isChunkLoadError(new TypeError('Failed to fetch dynamically imported module: /assets/Dashboard-abc.js'))).toBe(true)
    expect(isChunkLoadError(new Error('Loading chunk 12 failed'))).toBe(true)
    expect(isChunkLoadError(new Error('Cannot read properties of undefined'))).toBe(false)
  })

  it('catches render errors and recovers when user clicks retry', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    let shouldCrash = true

    function DynamicCrash() {
      if (shouldCrash) throw new Error('unexpected render boom')
      return <div>正常内容已恢复</div>
    }

    render(
      <ErrorBoundary>
        <DynamicCrash />
      </ErrorBoundary>
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('页面遇到了一点小状况')).toBeInTheDocument()
    expect(screen.getByText('unexpected render boom')).toBeInTheDocument()

    shouldCrash = false
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    expect(screen.getByText('正常内容已恢复')).toBeInTheDocument()
  })

  it('shows stale-version reload prompt for chunk load errors and wires reload/home callbacks', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const onReload = vi.fn()
    const onGoHome = vi.fn()

    render(
      <ErrorBoundary onReload={onReload} onGoHome={onGoHome}>
        <CrashOnce
          shouldCrash
          error={new TypeError('Failed to fetch dynamically imported module: /assets/Reports-old.js')}
        />
      </ErrorBoundary>
    )

    expect(screen.getByText('页面已更新到新版本')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '刷新加载最新版' }))
    expect(onReload).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: '返回首页' }))
    expect(onGoHome).toHaveBeenCalledTimes(1)
  })
})
