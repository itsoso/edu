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
})
