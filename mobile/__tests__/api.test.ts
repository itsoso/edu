import {api, ApiError} from '../src/lib/api';
import {afterEach, beforeEach, describe, expect, it, jest} from '@jest/globals';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(body),
    json: async () => body,
  } as Response;
}

describe('mobile API compatibility', () => {
  beforeEach(() => {
    global.fetch = jest.fn<typeof fetch>();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('builds assignment queries without URLSearchParams.set', async () => {
    const globals = globalThis as typeof globalThis & {URLSearchParams?: unknown};
    const original = globals.URLSearchParams;
    globals.URLSearchParams = class {
      set(): never {
        throw new Error('URL.searchParams.set is not implemented');
      }
    } as any;
    jest.mocked(global.fetch).mockResolvedValueOnce(jsonResponse([]));

    try {
      await expect(
        api.listAssignments({status: 'pending', mine_assigned: true}),
      ).resolves.toEqual([]);
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/assignments?status=pending&mine_assigned=true'),
        expect.anything(),
      );
    } finally {
      globals.URLSearchParams = original;
    }
  });

  it('polls an asynchronous scan-solve job to completion', async () => {
    jest.mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({job_id: 'job-1', status: 'processing'}, 202))
      .mockResolvedValueOnce(
        jsonResponse({
          status: 'done',
          result: {
            question_text: '1+1=?',
            subject: '数学',
            knowledge_point: '加法',
            difficulty: 'easy',
            answer: '2',
            solution_steps: '1 加 1 等于 2',
            common_mistakes: '',
          },
        }),
      );

    const result = await api.scanSolveMistake('file://q.jpg', 'q.jpg', 'image/jpeg', false);
    expect(result.answer).toBe('2');
    expect(global.fetch).toHaveBeenCalledTimes(2);
    expect(jest.mocked(global.fetch).mock.calls[1][0]).toContain(
      '/api/mistakes/scan-solve/job-1',
    );
  });

  it('retries GET automatically on transient 503 and network errors', async () => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({error: 'gateway busy'}, 503))
      .mockResolvedValueOnce(jsonResponse({vision_configured: true, vision_model: 'qwen'}));

    const cfg = await api.getDeskConfig();
    expect(cfg.vision_configured).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);

    jest.mocked(global.fetch).mockReset();
    jest
      .mocked(global.fetch)
      .mockRejectedValueOnce(new TypeError('Network request failed'))
      .mockResolvedValueOnce(jsonResponse({vision_configured: false, vision_model: ''}));

    const cfg2 = await api.getDeskConfig();
    expect(cfg2.vision_configured).toBe(false);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('does not retry on 401 or 400 client errors', async () => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({error: 'unauthorized'}, 401));

    await expect(api.getDeskConfig()).rejects.toMatchObject({
      status: 401,
      message: 'unauthorized',
    });
    expect(global.fetch).toHaveBeenCalledTimes(1);

    jest.mocked(global.fetch).mockReset();
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({error: 'bad payload'}, 400));

    await expect(api.getDeskConfig()).rejects.toBeInstanceOf(ApiError);
    expect(global.fetch).toHaveBeenCalledTimes(1);
  });

  it('uploads desk frames as binary multipart FormData with X-Desk-Camera-Token and retries on 502', async () => {
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({error: 'bad gateway'}, 502))
      .mockResolvedValueOnce(
        jsonResponse({ok: true, problem_id: 'p1', revision: 1, blueprint_status: 'extracting'}),
      );

    const cleanRes = await api.uploadDeskCleanFrameFile(
      'sess_1',
      'file:///tmp/edu_desk_clean.jpg',
      'cam_tok_xyz',
    );
    expect(cleanRes.ok).toBe(true);
    expect(global.fetch).toHaveBeenCalledTimes(2);
    const [url, init] = jest.mocked(global.fetch).mock.calls[0];
    const [, init2] = jest.mocked(global.fetch).mock.calls[1];
    expect(String(url)).toContain('/api/desk/sessions/sess_1/clean-frame');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)['X-Desk-Camera-Token']).toBe('cam_tok_xyz');
    expect((init?.headers as Record<string, string>)['Authorization']).toBeUndefined();
    expect(init?.body).toBeInstanceOf(FormData);
    // 每次重试都会重新构造独立 FormData 实例
    expect(init2?.body).toBeInstanceOf(FormData);
    expect(init2?.body).not.toBe(init?.body);

    jest.mocked(global.fetch).mockReset();
    jest.mocked(global.fetch).mockResolvedValueOnce(jsonResponse({ok: true, revision: 2}));
    const draftRes = await api.uploadDeskDraftFrameFile(
      'sess_1',
      'file:///tmp/edu_desk_draft.jpg',
      true,
      'cam_tok_xyz',
    );
    expect(draftRes.revision).toBe(2);
    const [draftUrl, draftInit] = jest.mocked(global.fetch).mock.calls[0];
    expect(String(draftUrl)).toContain('/api/desk/sessions/sess_1/draft-frame');
    expect(draftInit?.body).toBeInstanceOf(FormData);
  });

  it('aborts stalled requests after timeoutMs with TypeError Network request timed out', async () => {
    jest.useFakeTimers();
    jest.mocked(global.fetch).mockImplementation((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal as AbortSignal | undefined;
        if (sig) {
          sig.addEventListener('abort', () => {
            reject(new Error('Aborted'));
          });
        }
      });
    });

    const pending = api.getDeskSession('sess_timeout').catch((e) => e);
    // getDeskSession uses timeoutMs=6500, retries=1 (total <= 6500 + ~470 + 6500 ms)
    await jest.advanceTimersByTimeAsync(15000);
    const err = await pending;
    expect(err).toBeInstanceOf(TypeError);
    expect(err.message).toBe('Network request timed out');
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('supports ETag / 304 Not Modified conditional polling for session and camera status', async () => {
    const hdrs = {get: (k: string) => (k.toLowerCase() === 'etag' ? '"sv-5-0-0-0-0"' : null)};
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: hdrs as any,
        text: async () => JSON.stringify({session_id: 's1', paused: false}),
      } as Response)
      .mockResolvedValueOnce({
        ok: false,
        status: 304,
        headers: hdrs as any,
        text: async () => '',
      } as Response);

    const first = await api.pollDeskSession('s1', null);
    expect(first.notModified).toBe(false);
    expect(first.etag).toBe('"sv-5-0-0-0-0"');
    if (!first.notModified) {
      expect(first.data.session_id).toBe('s1');
    }

    const second = await api.pollDeskSession('s1', first.etag);
    expect(second).toEqual({notModified: true, etag: '"sv-5-0-0-0-0"'});
    const [, init2] = jest.mocked(global.fetch).mock.calls[1];
    expect((init2?.headers as Record<string, string>)['If-None-Match']).toBe('"sv-5-0-0-0-0"');
  });

  it('retries paged mistake queries on transient 503 and reads X-Total-Count', async () => {
    const hdrs = {get: (k: string) => (k === 'X-Total-Count' ? '12' : null)};
    jest
      .mocked(global.fetch)
      .mockResolvedValueOnce(jsonResponse({error: 'busy'}, 503))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: hdrs as any,
        text: async () => JSON.stringify([{id: 7}]),
        json: async () => [{id: 7}],
      } as Response);

    const res = await api.listMistakesPaged({subject: '数学', limit: 20, offset: 0});
    expect(res.total).toBe(12);
    expect(res.items).toHaveLength(1);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });
});
