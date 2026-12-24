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
    return sseResponse([piece(input.segments.map(({ id, text }) => JSON.stringify({ id, text: `译:${text}` })).join('\n')), 'data: [DONE]\n\n']);
  });
  const segments = Array.from({ length: 30 }, (_, i) => `seg ${i}`);
  const events = [];
  for await (const event of aiTranslateSegments(profile, { segments, target: 'zh-Hans' })) events.push(event);
  const progress = events.filter((e) => e.type === 'progress');
  const result = events.at(-1);
  assert.equal(calls.length, 1);
  assert.equal(progress.length, 30);
  assert.equal(result.type, 'result');
  assert.equal(result.results.length, 30);
  assert.equal(result.results[7], '译:seg 7');
  assert.ok(calls.every((c) => c.body.messages[0].role === 'system'));
});

test('批量翻译：模型不给出 JSONL 时逐段兜底，失败保留原文', async () => {
  let n = 0;
  mockFetch(async (body) => {
    n++;
    const content = body.messages[1].content;
    if (content.startsWith('{')) return sseResponse([piece('我不想输出 JSON'), 'data: [DONE]\n\n']);
    if (content === 'bad') return new Response('{"error":{"message":"nope"}}', { status: 500 });
    return sseResponse([piece(`单:${content}`), 'data: [DONE]\n\n']);
  });
  const events = [];
  for await (const event of aiTranslateSegments(profile, { segments: ['good', 'bad'], target: 'zh-Hans' })) events.push(event);
  assert.deepEqual(events.at(-1).results, ['单:good', 'bad']);
});

test('网页翻译：跨分片、乱序和重复 ID，补发时只请求漏掉的段落', async () => {
  const calls = mockFetch(() => calls.length === 1
    ? sseResponse([piece('{"id":1,"te'), piece('xt":"乙"}\n{"id":1,"text":"重复"}\n{"id":7,"text":"越界"}\n{"id":0')])
    : sseResponse([piece('{"id":0,"text":"甲"}')]));
  const events = [];
  for await (const event of aiTranslateSegments(profile, { segments: ['A', 'B'], target: 'zh-Hans' })) events.push(event);
  assert.deepEqual(events.filter(e => e.type === 'item').map(e => e.index), [1, 0]);
  assert.deepEqual(events.at(-1).results, ['甲', '乙']);
  assert.equal(calls.length, 2);
  assert.deepEqual(JSON.parse(calls[1].body.messages[1].content).segments, [{ id: 0, text: 'A' }]);
});

test('网页翻译：长文多批共享标题和相邻原文，参考段落不重复翻译', async () => {
  const calls = mockFetch(body => {
    const input = JSON.parse(body.messages[1].content);
    return sseResponse([piece(input.segments.map(row => JSON.stringify(row)).join('\n'))]);
  });
  const segments = Array.from({ length: 83 }, (_, i) => 'paragraph ' + i);
  const events = [];
  for await (const event of aiTranslateSegments(profile, { segments, context: { title: 'Article' }, target: 'zh-Hans' })) events.push(event);
  const inputs = calls.map(call => JSON.parse(call.body.messages[1].content));
  assert.deepEqual(inputs.map(input => input.segments.length), [32, 32, 19]);
  assert.equal(inputs[0].context.after, segments.slice(32, 34).join('\n'));
  assert.equal(inputs[1].context.before, segments.slice(29, 32).join('\n'));
  assert.equal(inputs[1].context.title, 'Article');
  assert.deepEqual(events.at(-1).results, segments);
  assert.deepEqual(packBatches(segments, 12000, 80, new Set([50])).map(batch => batch.length), [50, 33]);
});

test('网页翻译：首段在 SSE 未结束时即可回填', async () => {
  let stream;
  mockFetch(() => new Response(new ReadableStream({
    start(controller) {
      stream = controller;
      controller.enqueue(new TextEncoder().encode(piece('{"id":0,"text":"甲"}\n')));
    },
  })));
  const events = aiTranslateSegments(profile, { segments: ['A', 'B'], target: 'zh-Hans' });
  const first = await events.next();
  assert.deepEqual(first.value, { type: 'item', index: 0, text: '甲' });
  stream.enqueue(new TextEncoder().encode(piece('{"id":1,"text":"乙"}')));
  stream.close();
  const rest = [];
  for await (const event of events) rest.push(event);
  assert.deepEqual(rest.at(-1).results, ['甲', '乙']);
});

test('网页翻译：服务拒绝长请求时缩小批次并保留原 ID', async () => {
  const calls = mockFetch(body => {
    const { segments } = JSON.parse(body.messages[1].content);
    if (segments.length > 2) return new Response('too large', { status: 413 });
    return sseResponse([piece(segments.map(({ id }) => JSON.stringify({ id, text: '译' + id })).join('\n'))]);
  });
  const events = [];
  for await (const event of aiTranslateSegments(profile, { segments: ['a', 'b', 'c', 'd'], target: 'zh-Hans' })) events.push(event);
  assert.equal(calls.length, 3);
  assert.deepEqual(events.at(-1).results, ['译0', '译1', '译2', '译3']);
});

test('134 段空回复不会递归重发，实际请求数与进度一致', async () => {
  const calls = mockFetch(() => sseResponse(['data: [DONE]\n\n']));
  const events = [];
  const segments = Array.from({ length: 134 }, (_, i) => 'phrase ' + i);
  for await (const event of aiTranslateSegments(profile, { segments, target: 'zh-Hans', trackRequests: true })) events.push(event);
  assert.equal(calls.length, 5);
  assert.equal(events.filter(e => e.type === 'request' && e.active).length, 5);
  assert.equal(events.filter(e => e.type === 'request' && !e.active).length, 5);
  assert.equal(events.filter(e => e.failed).length, 134);
});

test('紧凑译文兼容数组包装，补发时按原 ID 保留帖子分组并计数', async () => {
  const calls = mockFetch(() => sseResponse([piece(calls.length === 1 ? '[[0,"甲"],\n[2,"丙"]]' : '[1,"乙"]')]));
  const events = [];
  const params = { segments: ['a', 'b', 'c'], target: 'zh-Hans', context: { groups: [0, 1, 1] }, trackRequests: true };
  for await (const event of aiTranslateSegments(profile, params)) events.push(event);
  assert.deepEqual(events.at(-1).results, ['甲', '乙', '丙']);
  assert.equal(calls.length, 2);
  assert.equal(events.filter(e => e.retry).length, 1);
  assert.deepEqual(JSON.parse(calls[1].body.messages[1].content).context.groups, [1]);
});

test('网页翻译：最后一条无换行，收到全部 ID 后释放仍挂起的连接', async () => {
  let cancelled = false;
  mockFetch(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(piece('[0,"甲"]')));
    },
    cancel() { cancelled = true; },
  })));
  const events = [];
  for await (const event of aiTranslateSegments(profile, { segments: ['a'], target: 'zh-Hans' })) events.push(event);
  assert.deepEqual(events.at(-1).results, ['甲']);
  assert.ok(cancelled);
});

const mt = { ...profile, model: 'tencent/Hunyuan-MT-7B' };
async function mtEvents(segments) {
  const events = [];
  for await (const event of aiTranslateSegments(mt, { segments, target:'zh-Hans', trackRequests:true })) events.push(event);
  return events;
}

test('混元按数字键回填，兼容实际接口返回的代码围栏、错位全角冒号、乱序与跨片', async () => {
  const calls = mockFetch(() => sseResponse([piece('~~~\n{"2："拉取请求",\n"0":"工作'), piece('原理","1"："时间：明天"}\n~~~')]));
  const events = await mtEvents(['How it works','Time: tomorrow','Pull requests']);
  assert.deepEqual(events.at(-1).results, ['工作原理','时间：明天','拉取请求']);
  assert.equal(calls.length, 1);
  const messages = calls[0].body.messages;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'user');
  assert.deepEqual(JSON.parse(messages[0].content.split('\n\n').at(-1)), {0:'How it works',1:'Time: tomorrow',2:'Pull requests'});
});

test('混元漏掉行内标记时只补译该段文字，不重发成功段落', async () => {
  const calls = mockFetch(() => sseResponse([piece(['{"0":"甲","1":"乙丙"}','乙','丙'][calls.length - 1])]));
  const events = await mtEvents(['A','B⟦1⟧C⟦/1⟧']);
  assert.deepEqual(events.at(-1).results, ['甲','乙⟦1⟧丙⟦/1⟧']);
  assert.deepEqual(calls.slice(1).map(c => c.body.messages[0].content.split('\n\n').at(-1)), ['B','C']);
});

test('混元短标签去掉多余分号和重复原文，正文内部标点保留', async () => {
  mockFetch(() => sseResponse([piece('{"0":"；对话；","1":"提交（Commits）；","2":"正文；后文。"}')]));
  const events = await mtEvents(['Conversation','Commits','First; second.']);
  assert.deepEqual(events.at(-1).results, ['对话','提交','正文；后文。']);
});

test('混元英文原样回显、名称异常扩写时保留原文', async () => {
  for (const [input, output] of [['How it works','How it works'],['mitmproxy','Mitmproxy 是一个用于拦截和重定向网络流量的工具。']]) {
    const calls = mockFetch(() => sseResponse([piece(calls.length === 1 ? JSON.stringify({0:output}) : output)]));
    const events = await mtEvents([input]);
    assert.equal(calls.length, 2);
    assert.equal(events.filter(e => e.failed).length, 1);
    assert.deepEqual(events.at(-1).results, [input]);
  }
});

test('混元 102 段支持普通 JSON、无换行、空响应与带引号的译文', async () => {
  const segments = Array.from({ length: 102 }, (_, i) => 'Review paragraph ' + i);
  for (const mode of ['merged','json','empty']) {
    const calls = mockFetch(body => {
      const input = body.messages[0].content.split('\n\n').at(-1);
      const raw = input.replaceAll('Review paragraph ', '“段落”');
      if (mode === 'json') return Response.json({ choices: [{ message: { content: raw } }] });
      return sseResponse([piece(mode === 'empty' ? '' : raw)]);
    });
    const events = await mtEvents(segments);
    assert.equal(calls.length, 4);
    if (mode === 'empty') assert.ok(events.some(e => e.reason === '模型返回空内容'));
    else assert.deepEqual(events.at(-1).results, segments.map((_, i) => '“段落”' + i));
  }
});

test('混元 105 段含行内元素，合并换行不会放大为逐条请求', async () => {
  const segments = Array.from({ length: 105 }, (_, i) => 'Section ' + i + (i < 12 ? ' ⟦1⟧Note ' + i + '⟦/1⟧' : ''));
  const translate = s => s.replaceAll('Section', '章节').replaceAll('Note', '说明');
  const calls = mockFetch(body => sseResponse([piece(translate(body.messages[0].content.split('\n\n').at(-1)))]));
  const events = await mtEvents(segments);
  assert.deepEqual(events.at(-1).results, segments.map(translate));
  assert.equal(calls.length, 4);
});

test('混元单独补译仍返回合并结果时保留原文', async () => {
  const calls = mockFetch(() => sseResponse([piece('甲乙丙')]));
  const events = await mtEvents(['Alpha', 'Beta', 'Gamma']);
  assert.deepEqual(events.at(-1).results, ['Alpha','Beta','Gamma']);
  assert.equal(calls.length, 5);
  assert.equal(events.filter(e => e.failed).length, 3);
});

test('混元丢弃所有数字键时，85 段无数字正文都能单独回填，每条只补一次', async () => {
  const segments = Array.from({ length: 85 }, (_, i) => 'Natural paragraph about ' + String.fromCharCode(65 + Math.floor(i / 26), 65 + i % 26));
  const calls = mockFetch(body => {
    const input = body.messages[0].content.split('\n\n').at(-1);
    return sseResponse([piece(input.startsWith('{') ? '整批被合并' : input.replace('Natural paragraph about ', '介绍段落'))]);
  });
  const events = await mtEvents(segments);
  assert.deepEqual(events.at(-1).results, segments.map(s => '介绍段落' + s.slice(-2)));
  assert.equal(events.filter(e => e.failed).length, 0);
  assert.equal(events.filter(e => e.type === 'fallback').reduce((n, e) => n + e.count, 0), 85);
  assert.equal(calls.length, 91);
});

test('混元重复键、未知键、截断内容不覆盖成功结果，片段去重补发', async () => {
  const calls = mockFetch(body => {
    const input = body.messages[0].content.split('\n\n').at(-1);
    const translated = { First: '第一', Second: '第二', shared: '相同' }[input];
    return sseResponse([piece(translated || (input.includes('Done') ? '{"0":"完成","1":"错误","1":"重复","9":"未知","2":"未结束' : '合并内容'))]);
  });
  const events = await mtEvents(['Done', 'First⟦1⟧shared⟦/1⟧', 'Second⟦1⟧shared⟦/1⟧']);
  assert.deepEqual(events.at(-1).results, ['完成', '第一⟦1⟧相同⟦/1⟧', '第二⟦1⟧相同⟦/1⟧']);
  assert.equal(calls.filter(call => call.body.messages[0].content.includes('Done')).length, 1);
  assert.equal(calls.filter(call => call.body.messages[0].content.endsWith('\n\nshared')).length, 1);
});

test('混元保护版本比较符，整句重试时恢复原格式且不泄露替代符', async () => {
  const calls = mockFetch(() => sseResponse([piece(calls.length === 1
    ? '{"0":"不完整","1":"启用 LT_REF_1 即可。"}'
    : '{"0":"<b1>适用于 LT_VER_1 的版本</b1>"}')]));
  const events = await mtEvents(['⟦1⟧For versions <27.3.1⟦/1⟧','Enable ⟦1⟧⟦/1⟧.']);
  assert.deepEqual(events.at(-1).results, ['⟦1⟧适用于 <27.3.1 的版本⟦/1⟧','启用 ⟦1⟧⟦/1⟧ 即可。']);
  assert.equal(calls.length, 2);
  assert.ok(calls.every(call => !call.body.messages[0].content.includes('<27.3.1')));
});

test('混元多处行内元素合批失败先重发完整句子，不分别翻译专有名词和编号', async () => {
  const original = '⟦1⟧Example⟦/1⟧ published ⟦2⟧R-123⟦/2⟧.';
  const translation = '⟦1⟧Example⟦/1⟧ 发布了 ⟦2⟧R-123⟦/2⟧。';
  const calls = mockFetch(() => sseResponse([piece([JSON.stringify({0:'标题'}), '{}', JSON.stringify({0:translation})][calls.length - 1])]));
  const events = await mtEvents(['Heading', original]);
  assert.equal(calls.length, 3);
  assert.deepEqual(events.at(-1).results, ['标题',translation]);
  assert.deepEqual(JSON.parse(calls[2].body.messages[0].content.split('\n\n').at(-1)), {0:original});
});

test('混元中文语序可以前移行内代码，所有原代码标记必须完整且只出现一次', async () => {
  const calls = mockFetch(() => sseResponse([piece('{"0":"为 LT_REF_3 中的新参数 LT_REF_1 / LT_REF_2 添加了测试。"}')]));
  const events = await mtEvents(['Added tests for ⟦1⟧⟦/1⟧ / ⟦2⟧⟦/2⟧ in ⟦3⟧⟦/3⟧.']);
  assert.deepEqual(events.at(-1).results, ['为 ⟦3⟧⟦/3⟧ 中的新参数 ⟦1⟧⟦/1⟧ / ⟦2⟧⟦/2⟧ 添加了测试。']);
  assert.equal(calls.length, 1);
});

test('混元不能把嵌套元素移动到不同的父节点', async () => {
  const calls = mockFetch(() => sseResponse([piece(calls.length === 1
    ? '{"0":"⟦1⟧外层⟦/1⟧⟦2⟧内层⟦/2⟧"}'
    : '{"0":"<b1>外层<b2>内层</b2></b1>"}')]));
  const events = await mtEvents(['⟦1⟧outer⟦2⟧inner⟦/2⟧⟦/1⟧']);
  assert.deepEqual(events.at(-1).results, ['⟦1⟧外层⟦2⟧内层⟦/2⟧⟦/1⟧']);
  assert.equal(calls.length, 2);
});

test('混元单条补译遇到限流立即停止', async () => {
  const calls = mockFetch(() => calls.length < 3 ? sseResponse([piece('合并')]) : new Response('busy', {status:429}));
  const events = await mtEvents(['Alpha', 'Beta', 'Gamma']);
  assert.equal(calls.length, 3);
  assert.ok(events.some(e => e.type === 'blocked' && e.status === 429));
});

test('网页遇到 429 停止调度，不对每路请求独立连试三次', async () => {
  for (const model of ['tencent/Hunyuan-MT-7B', 'mock']) {
    const calls = mockFetch(() => new Response('busy', { status:429 }));
    const events = [];
    for await (const event of aiTranslateSegments({ ...profile, model },
      { segments: Array.from({ length: 134 }, (_, i) => 'paragraph ' + i), target:'zh-Hans', trackRequests:true })) events.push(event);
    assert.equal(calls.length, 3);
    assert.ok(events.some(e => e.type === 'blocked' && e.status === 429));
    assert.ok(!events.some(e => e.retry));
  }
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
