/**
 * Mobile 增量 SSE 解析器，正确处理跨 chunk 边界、CRLF/LF、注释心跳与多行 data。
 */

export type ParsedSseEvent = {
  event: string
  data: Record<string, any>
}

export class SseChunkParser {
  private buffer = ''

  constructor(private readonly onEvent: (ev: ParsedSseEvent) => void) {}

  feed(chunk: string): void {
    if (!chunk) return
    this.buffer += chunk
    const blocks = this.buffer.split(/\r?\n\r?\n/)
    this.buffer = blocks.pop() ?? ''
    for (const block of blocks) {
      if (block.trim()) {
        this.dispatchBlock(block)
      }
    }
  }

  flush(): void {
    const tail = this.buffer
    this.buffer = ''
    if (tail.trim()) {
      this.dispatchBlock(tail)
    }
  }

  private dispatchBlock(block: string): void {
    let evName = 'message'
    const dataLines: string[] = []
    for (const rawLine of block.split(/\r?\n/)) {
      const line = rawLine.trimEnd()
      if (!line || line.startsWith(':')) continue
      if (line.startsWith('event:')) {
        evName = line.slice(6).trim() || 'message'
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart())
      }
    }
    if (!dataLines.length) return
    const joined = dataLines.join('\n')
    if (!joined.trim()) return
    try {
      const parsed = JSON.parse(joined)
      this.onEvent({
        event: evName,
        data: parsed && typeof parsed === 'object' ? parsed : { value: parsed },
      })
    } catch {
      this.onEvent({ event: evName, data: { text: joined, parse_error: true } })
    }
  }
}
