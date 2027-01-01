import { describe, expect, it } from '@jest/globals'
import { SseChunkParser, type ParsedSseEvent } from '../src/lib/sseParser'

describe('Mobile SseChunkParser', () => {
  it('reassembles split SSE chunks, skips comments, and flushes trailing event', () => {
    const events: ParsedSseEvent[] = []
    const parser = new SseChunkParser((ev) => events.push(ev))

    parser.feed(': keepalive\n\nevent: stage\ndata: {"stage":"vision","label":"正在')
    parser.feed('看图"}\r\n\r\nevent: delta\ndata: {"text":"第一步"}\n\n')
    parser.feed('event: done\ndata: {"content":"第一步"}')
    parser.flush()

    expect(events).toEqual([
      { event: 'stage', data: { stage: 'vision', label: '正在看图' } },
      { event: 'delta', data: { text: '第一步' } },
      { event: 'done', data: { content: '第一步' } },
    ])
  })

  it('ignores empty data lines and marks malformed JSON with parse_error', () => {
    const events: ParsedSseEvent[] = []
    const parser = new SseChunkParser((ev) => events.push(ev))
    parser.feed('event: ping\ndata: \n\nevent: delta\ndata: raw-chunk\n\n')
    expect(events).toEqual([
      { event: 'delta', data: { text: 'raw-chunk', parse_error: true } },
    ])
  })
})
