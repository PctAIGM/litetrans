import test from 'node:test';
import assert from 'node:assert/strict';
import { aiTranslateSegments, aiTranslateTextStream, aiOcrStream, packBatches, testProfile } from '../extension/shared/ai/tasks.js';
import { chatCompletionsUrl, extractText } from '../extension/shared/ai/openai.js';
import { segmentsSystemPrompt, translateSystemPrompt } from '../extension/shared/ai/prompts.js';

const profile = { id: 'p', type: 'openai', baseUrl: 'https://api.example.com/v1', apiKey: 'secret', model: 'test-model', supportsVision: true, temperature: null };

function sseResponse(chunks) {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const piece = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

/** 安装一个假的 fetch，并记录每次请求。 */
function mockFetch(responder) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, init, body });
    return responder(body, init);
  };
  return calls;
}

test('接口地址规整', () => {
  assert.equal(chatCompletionsUrl('https://api.example.com/v1/'), 'https://api.example.com/v1/chat/completions');
  assert.equal(chatCompletionsUrl('https://api.example.com/v1/chat/completions'), 'https://api.example.com/v1/chat/completions');
  assert.throws(() => chatCompletionsUrl('  '));
});

test('content 是分片数组时也能取出文字', () => {
  assert.equal(extractText([{ type: 'text', text: 'a' }, { type: 'image_url' }]), 'a');
  assert.equal(extractText('b'), 'b');
});

test('提示词包含目标语言与占位符说明', () => {
  const system = segmentsSystemPrompt('zh-Hans', '');
  assert.match(system, /Simplified Chinese/);
  assert.match(system, /⟦1⟧…⟦\/1⟧/);
  assert.match(translateSystemPrompt('ja', '请用敬语'), /Japanese/);
  assert.match(translateSystemPrompt('ja', '请用敬语'), /请用敬语/);
});

test('整段翻译：流式输出并带上密钥头', async () => {
  const calls = mockFetch(async () => sseResponse([piece('你'), piece('好'), 'data: [DONE]\n\n']));
  let out = '';
  for await (const delta of aiTranslateTextStream(profile, { text: 'hello', target: 'zh-Hans' })) out += delta;
  assert.equal(out, '你好');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer secret');
  assert.equal(calls[0].body.stream, true);
  assert.equal(calls[0].body.model, 'test-model');
});

test('长文本分成多块依次翻译', async () => {
  const calls = mockFetch(async (body) => sseResponse([piece(body.messages[1].content.length > 100 ? '[长]' : '[短]'), 'data: [DONE]\n\n']));
  const text = `${'a'.repeat(1500)}\n\n${'b'.repeat(1500)}\n\n${'c'.repeat(1500)}`;
  let out = '';
  for await (const delta of aiTranslateTextStream(profile, { text, target: 'zh-Hans' })) out += delta;
  assert.equal(calls.length, 3);
  assert.equal(out, '[长]\n\n[长]\n\n[长]');
});

test('批量翻译：进度事件与结果顺序', async () => {
  const calls = mockFetch(async (body) => {
    const input = JSON.parse(body.messages[1].content);
    return sseResponse([piece(JSON.stringify(input.map((s) => `译:${s}`))), 'data: [DONE]\n\n']);
  });
  const segments = Array.from({ length: 30 }, (_, i) => `seg ${i}`);
  const events = [];
  for await (const event of aiTranslateSegments(profile, { segments, target: 'zh-Hans' })) events.push(event);
  const progress = events.filter((e) => e.type === 'progress');
  const result = events.at(-1);
  assert.ok(progress.length >= 2);
  assert.equal(result.type, 'result');
  assert.equal(result.results.length, 30);
  assert.equal(result.results[7], '译:seg 7');
  assert.ok(calls.every((c) => c.body.messages[0].role === 'system'));
});

test('批量翻译：模型不给出数组时逐段兜底，失败保留原文', async () => {
  let n = 0;
  mockFetch(async (body) => {
    n++;
    const content = body.messages[1].content;
    if (content.startsWith('[')) return sseResponse([piece('我不想输出 JSON'), 'data: [DONE]\n\n']);
    if (content === 'bad') return new Response('{"error":{"message":"nope"}}', { status: 500 });
    return sseResponse([piece(`单:${content}`), 'data: [DONE]\n\n']);
  });
  const events = [];
  for await (const event of aiTranslateSegments(profile, { segments: ['good', 'bad'], target: 'zh-Hans' })) events.push(event);
  assert.deepEqual(events.at(-1).results, ['单:good', 'bad']);
});

test('批量打包：按字符预算与条数上限', () => {
  const batches = packBatches(['a', 'b', 'c'], 2, 10);
  assert.equal(batches.length, 2);
  assert.deepEqual(packBatches(['aa', 'bb', 'cc'], 4, 10).map((b) => b.map((x) => x.text)), [['aa', 'bb'], ['cc']]);
  assert.deepEqual(packBatches(Array.from({ length: 20 }, (_, i) => String(i)), 10000, 12).map((b) => b.length), [12, 8]);
  assert.deepEqual(packBatches([]), []);
});

test('截图识别：需要勾选支持图片', async () => {
  mockFetch(async (body) => {
    assert.equal(body.messages[1].content[1].type, 'image_url');
    return sseResponse([piece('OCR TEXT'), 'data: [DONE]\n\n']);
  });
  let out = '';
  for await (const delta of aiOcrStream(profile, { imageDataUrl: 'data:image/png;base64,AAA' })) out += delta;
  assert.equal(out, 'OCR TEXT');
  await assert.rejects(
    async () => {
      for await (const _ of aiOcrStream({ ...profile, supportsVision: false }, { imageDataUrl: 'x' })) void _;
    },
    /支持图片/,
  );
});

test('HTTP 错误带中文提示；测试连接返回耗时', async () => {
  mockFetch(async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }));
  await assert.rejects(
    async () => {
      for await (const _ of aiTranslateTextStream(profile, { text: 'x', target: 'zh-Hans' })) void _;
    },
    /HTTP 401.*密钥无效.*bad key/,
  );
  mockFetch(async () => sseResponse([piece('O'), piece('K'), 'data: [DONE]\n\n']));
  const result = await testProfile(profile);
  assert.equal(result.ok, true);
  assert.equal(result.message, 'OK');
  assert.equal(typeof result.latencyMs, 'number');
});

test('网络错误给出可读信息', async () => {
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };
  await assert.rejects(
    async () => {
      for await (const _ of aiTranslateTextStream(profile, { text: 'x', target: 'zh-Hans' })) void _;
    },
    /无法连接到 api.example.com/,
  );
});

test('模型说完（finish_reason）就结束，不等接口断开连接', async () => {
  // 有的接口发完最后一个分片后连接迟迟不断开：以前会一直等到超时，界面上的“翻译中 / 停止”下不去
  const encoder = new TextEncoder();
  let cancelled = false;
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(piece('你')));
      controller.enqueue(encoder.encode(piece('好')));
      controller.enqueue(encoder.encode(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`));
      // 之后一直不发 [DONE]、也不关流
    },
    cancel() {
      cancelled = true;
    },
  });
  globalThis.fetch = async () => new Response(stream, { status: 200 });
  let out = '';
  for await (const delta of aiTranslateTextStream(profile, { text: 'hello', target: 'zh-Hans' })) out += delta;
  assert.equal(out, '你好');
  assert.equal(cancelled, true, '停下来后应当主动断开连接');
});
