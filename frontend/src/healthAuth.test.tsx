import { afterEach, describe, expect, it, vi } from 'vitest'
import { cleanup, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HealthLogin, sanitizeNextPath, useLoginProvider } from './healthAuth'

function Probe() {
  const { provider, error } = useLoginProvider()
  return <div>{error || provider || 'loading'}</div>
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
  it('reads the server-selected provider', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ provider: 'health' }) }))
    render(<Probe />)
    await waitFor(() => expect(screen.getByText('health')).toBeTruthy())
  })
  it('does not fall back to password auth when discovery fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false }))
    render(<Probe />)
    await waitFor(() => expect(screen.getByText('登录服务暂时不可用，请刷新重试。')).toBeTruthy())
    expect(screen.queryByText('local')).toBeNull()
  })
})
