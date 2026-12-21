/**
 * 文本流里按 SSE（Server-Sent Events）格式切出事件数据。
 * OpenAI 兼容接口的流式响应就是这种格式：`data: {...}\n\n`。
 */
export class SseParser {
  constructor() {
    this.buffer = '';
    this.dataLines = [];
    this.eventName = '';
  }

  /** 喂入一段文本，返回这次解析出的完整事件（可能为空数组）。 */
  push(chunk) {
    this.buffer += chunk;
    const events = [];
    let idx;
    while ((idx = this.indexOfLineBreak()) !== null) {
      const line = this.buffer.slice(0, idx.index);
      this.buffer = this.buffer.slice(idx.index + idx.length);
      const event = this.consumeLine(line);
      if (event) events.push(event);
    }
    return events;
  }

  /** 流结束时调用，返回残留部分里可能剩下的最后一个事件。 */
  end() {
    const rest = this.buffer;
    this.buffer = '';
    const events = [];
    if (rest) {
      const event = this.consumeLine(rest.replace(/\r$/, ''));
      if (event) events.push(event);
    }
    if (this.dataLines.length) {
      const data = this.dataLines.join('\n');
      this.dataLines = [];
      const name = this.eventName;
      this.eventName = '';
      events.push({ event: name || 'message', data });
    }
    return events;
  }

  indexOfLineBreak() {
    const i = this.buffer.indexOf('\n');
    if (i < 0) return null;
    if (i > 0 && this.buffer[i - 1] === '\r') return { index: i - 1, length: 2 };
    return { index: i, length: 1 };
  }

  consumeLine(line) {
    if (line === '') {
      if (!this.dataLines.length) {
        this.eventName = '';
        return null;
      }
      const data = this.dataLines.join('\n');
      this.dataLines = [];
      const name = this.eventName;
      this.eventName = '';
      return { event: name || 'message', data };
    }
    if (line.startsWith(':')) return null;
    if (line.startsWith('event:')) {
      this.eventName = line.slice(6).trim();
      return null;
    }
    if (line.startsWith('data:')) {
      this.dataLines.push(line.slice(5).replace(/^ /, ''));
    }
    return null;
  }
}

/**
 * 把 fetch 响应体迭代成 SSE 事件。
 * @param {Response} response
 * @param {() => boolean} [isDone] 每产出一个事件后问一次：返回 true 就不再读了（有的接口发完内容后
 *   迟迟不断开连接，靠它及时结束），并主动断开连接
 */
export async function* iterateSse(response, isDone) {
  if (!response.body) throw new Error('响应没有可读的正文');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  let drained = false;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        drained = true;
        break;
      }
      for (const event of parser.push(decoder.decode(value, { stream: true }))) {
        yield event;
        if (isDone?.()) return;
      }
    }
    const tail = decoder.decode();
    for (const event of parser.push(tail)) {
      yield event;
      if (isDone?.()) return;
    }
    for (const event of parser.end()) yield event;
  } finally {
    // 没读完就停了：主动断开，别让连接一直挂着
    if (!drained) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
