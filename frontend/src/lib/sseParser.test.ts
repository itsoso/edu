import { describe, expect, it } from 'vitest'
import { SseChunkParser, type ParsedSseEvent } from './sseParser'

describe('SseChunkParser', () => {
  it('handles chunk boundaries, CRLF, keepalive comments, and trailing flush', () => {
    const events: ParsedSseEvent[] = []
    const parser = new SseChunkParser((ev) => events.push(ev))

    parser.feed(': keepalive\r\n\r\nevent: stage\r\ndata: {"label":"正在')
    parser.feed('查错题"}\r\n\r\nevent: delta\ndata: {"text":"你好"}\n\n')
    parser.feed('event: done\ndata: {"content":"你好"}')
    parser.flush()

    expect(events).toEqual([
      { event: 'stage', data: { label: '正在查错题' } },
      { event: 'delta', data: { text: '你好' } },
      { event: 'done', data: { content: '你好' } },
    ])
  })

  it('ignores empty data lines and flags malformed JSON with parse_error', () => {
    const events: ParsedSseEvent[] = []
    const parser = new SseChunkParser((ev) => events.push(ev))
    parser.feed('event: ping\ndata:   \n\nevent: delta\ndata: plain-text\n\n')
    expect(events).toEqual([
      { event: 'delta', data: { text: 'plain-text', parse_error: true } },
    ])
  })
})
