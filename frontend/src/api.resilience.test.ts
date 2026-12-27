import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { api, ApiError } from './api'

function jsonRes(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as Response
}

describe('web api resilience', () => {
  beforeEach(() => {
    global.fetch = vi.fn()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('retries GET once on transient 503 and network TypeError', async () => {
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonRes({ error: 'busy' }, 503))
      .mockResolvedValueOnce(jsonRes([]))

    await expect(api.listExams()).resolves.toEqual([])
    expect(global.fetch).toHaveBeenCalledTimes(2)

    vi.mocked(global.fetch).mockReset()
    vi.mocked(global.fetch)
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonRes([]))

    await expect(api.listExams()).resolves.toEqual([])
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it('never retries 401 client errors or mutating POST 503 responses', async () => {
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonRes({ error: 'unauthorized' }, 401))
    await expect(api.listExams()).rejects.toBeInstanceOf(ApiError)
    expect(global.fetch).toHaveBeenCalledTimes(1)

    vi.mocked(global.fetch).mockReset()
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonRes({ error: 'bad_gateway' }, 503))
    await expect(
      api.createMistake({ subject: '数学', reason: '计算错', question_text: '1+1' })
    ).rejects.toMatchObject({ status: 503 })
    expect(global.fetch).toHaveBeenCalledTimes(1)
  })

  it('aborts stalled GET requests with a timeout TypeError', async () => {
    vi.useFakeTimers()
    vi.mocked(global.fetch).mockImplementation((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal
        if (sig) {
          sig.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')))
        }
      })
    })

    const pending = api.listExams().catch((err) => err)
    // 2 attempts * 20_000ms + 350ms backoff
    await vi.advanceTimersByTimeAsync(41_000)
    const err = await pending
    expect(err).toBeInstanceOf(TypeError)
    expect(err.message).toContain('超时')
    expect(global.fetch).toHaveBeenCalledTimes(2)
  })

  it('retries listMistakesPaged on 503 and extracts JSON error + fires unauthorized listener on 401', async () => {
    const hdrs = { get: (k: string) => (k === 'X-Total-Count' ? '2' : null) }
    vi.mocked(global.fetch)
      .mockResolvedValueOnce(jsonRes({ error: 'busy' }, 503))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: hdrs,
        json: async () => [{ id: 1 }],
        text: async () => '[{"id":1}]',
      } as unknown as Response)

    const page = await api.listMistakesPaged({ subject: '数学', limit: 10, offset: 0 })
    expect(page.total).toBe(2)
    expect(page.items).toHaveLength(1)
    expect(global.fetch).toHaveBeenCalledTimes(2)

    vi.mocked(global.fetch).mockReset()
    const { onUnauthorized } = await import('./api')
    const unauthSpy = vi.fn()
    const off = onUnauthorized(unauthSpy)
    vi.mocked(global.fetch).mockResolvedValueOnce(jsonRes({ error: 'session_expired' }, 401))
    try {
      await expect(api.listEssays({ q: '春游' })).rejects.toMatchObject({
        status: 401,
        message: 'session_expired',
      })
      expect(unauthSpy).toHaveBeenCalledTimes(1)
    } finally {
      off()
    }
  })
})
