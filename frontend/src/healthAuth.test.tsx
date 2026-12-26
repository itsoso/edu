import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { api, onUnauthorized } from './api'
import { HealthLogin, sanitizeNextPath, useLoginProvider } from './healthAuth'

function Probe() {
  const { provider, error, retry } = useLoginProvider()
  return (
    <div>
      <span>{error || provider || 'loading'}</span>
      {error && <button type="button" onClick={retry}>重试</button>}
    </div>
  )
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

describe('Health login', () => {
  it('navigates to same-origin SSO start without collecting passwords', () => {
    render(<HealthLogin />)
    expect(screen.getByRole('link').getAttribute('href')).toBe('/api/auth/health/start')
    expect(document.querySelector('input[type=password]')).toBeNull()
  })
  it('preserves a safe in-app next path and rejects external redirects', () => {
    render(<HealthLogin nextPath="/desk?tab=live" />)
    expect(screen.getByRole('link').getAttribute('href')).toBe('/api/auth/health/start?next=%2Fdesk%3Ftab%3Dlive')
    expect(sanitizeNextPath('//evil.example')).toBe('/')
    expect(sanitizeNextPath('https://evil.example')).toBe('/')
    expect(sanitizeNextPath('/login')).toBe('/')
    expect(sanitizeNextPath('/api/auth/logout')).toBe('/')
  })
  it('shows an actionable retry banner when returning with ssoError and prevents double click', () => {
    render(<HealthLogin ssoError="retry" />)
    expect(screen.getByRole('alert').textContent).toContain('重新点击')
    const link = screen.getByRole('link')
    expect(link.getAttribute('href')).toBe('/api/auth/health/start')
    const first = createEvent.click(link)
    first.preventDefault() // avoid jsdom unimplemented full-page navigation error
    fireEvent(link, first)
    expect(link.textContent).toContain('正在前往 Health 登录')
    expect(link.getAttribute('aria-disabled')).toBe('true')
    const second = createEvent.click(link)
    fireEvent(link, second)
    expect(second.defaultPrevented).toBe(true)
  })
  it('renders session-expired notice and retry button when provider discovery fails', () => {
    const onRetry = vi.fn()
    render(<HealthLogin ssoError="expired" nextPath="/desk" />)
    expect(screen.getByRole('alert').textContent).toContain('8 小时')
    expect(screen.getByRole('link').getAttribute('href')).toBe('/api/auth/health/start?next=%2Fdesk')
    cleanup()
    render(<HealthLogin error="登录服务暂时不可用，请刷新重试。" onRetry={onRetry} />)
    fireEvent.click(screen.getByRole('button', { name: '重新检查登录服务' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })
  it('reads the server-selected provider', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ provider: 'health' }) }))
    render(<Probe />)
    await waitFor(() => expect(screen.getByText('health')).toBeTruthy())
  })
  it('does not fall back to password auth when discovery fails and supports manual retry', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce({ ok: false })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ provider: 'health' }) })
    vi.stubGlobal('fetch', fetchMock)
    render(<Probe />)
    await waitFor(() => expect(screen.getByText('登录服务暂时不可用，请刷新重试。')).toBeTruthy())
    expect(screen.queryByText('local')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '重试' }))
    await waitFor(() => expect(screen.getByText('health')).toBeTruthy())
  })
  it('notifies unauthorized listeners on 401 session API errors but ignores camera-token endpoints', async () => {
    const spy = vi.fn()
    const unsubscribe = onUnauthorized(spy)
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      text: async () => JSON.stringify({ error: 'unauthorized' }),
    }))
    try {
      await expect(api.listExams()).rejects.toThrow('unauthorized')
      expect(spy).toHaveBeenCalledTimes(1)
      await expect(api.uploadDeskSheetFrame('sid-1', 'abc', 'cam-token')).rejects.toThrow('unauthorized')
      expect(spy).toHaveBeenCalledTimes(1)
    } finally {
      unsubscribe()
    }
  })
})
