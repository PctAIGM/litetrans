import test from 'node:test';
import assert from 'node:assert/strict';
import { SseParser, iterateSse } from '../extension/shared/sse.js';

test('解析基本事件，并跨块拼接', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push('data: {"a":1}\n\n'), [{ event: 'message', data: '{"a":1}' }]);
  assert.deepEqual(parser.push('data: {"b":'), []);
  assert.deepEqual(parser.push('2}\n\ndata: [DONE]\n\n'), [
    { event: 'message', data: '{"b":2}' },
    { event: 'message', data: '[DONE]' },
  ]);
});

test('支持 CRLF、注释、event 名和多行 data', () => {
  const parser = new SseParser();
  const events = parser.push(': keep-alive\r\nevent: ping\r\ndata: line1\r\ndata: line2\r\n\r\n');
  assert.deepEqual(events, [{ event: 'ping', data: 'line1\nline2' }]);
});

test('流结束时把残留的最后一个事件吐出来', () => {
  const parser = new SseParser();
  assert.deepEqual(parser.push('data: tail'), []);
  assert.deepEqual(parser.end(), [{ event: 'message', data: 'tail' }]);
});

test('iterateSse 逐字节切分也能正确还原', async () => {
  const text = 'data: one\n\ndata: two\n\n';
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
      controller.close();
    },
  });
  const events = [];
  for await (const event of iterateSse(new Response(stream))) events.push(event.data);
  assert.deepEqual(events, ['one', 'two']);
});

test('iterateSse 调用方说“够了”就停，并断开没读完的流', async () => {
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('data: first\n\ndata: last\n\n'));
      // 后面既不再发数据，也不关闭
    },
    cancel() {
      cancelled = true;
    },
  });
  const events = [];
  // 判定在“取下一条”时进行，那时 events 里是已经拿到的全部事件
  for await (const event of iterateSse(new Response(stream), () => events.at(-1) === 'last')) events.push(event.data);
  assert.deepEqual(events, ['first', 'last']);
  assert.equal(cancelled, true);
});
