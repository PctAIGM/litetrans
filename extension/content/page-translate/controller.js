/**
 * 整页翻译的调度：收集单位、排队、调用引擎、写入、处理动态内容、维护悬浮球。
 *
 * - Chrome 内置引擎：按“叶子单位”纯文本翻译，几个翻译器实例各跑一条、每条顺序处理。
 * - 必应在线引擎：也是叶子单位，经后台翻译——几段拼成一次请求、并发几路，每段回来就写入。
 * - AI 引擎：按“块级单位”带占位符批量翻译，按阅读顺序合批并流式回填。
 *
 * 翻译方向自动决定：页面语言和目标语言相同时改译成第二目标语言（见 shared/languages.js）。
 */

/** @typedef {import('./renderer.js').PageMode} PageMode */

import { packBatches, neighborContext, SEGMENT_CONCURRENCY, SEGMENT_BATCH_CHARS, SEGMENT_BATCH_SIZE } from '../../shared/ai/page-batches.js';
import { SEGMENTS_PER_REQUEST, SEGMENT_REQUEST_CHARS } from '../../shared/online/bing.js';
import { BUILTIN_ENGINE, ONLINE_ENGINE, resolveEngine, updateSettings } from '../../shared/settings.js';
import { guessLanguage, isSameLanguage, resolveTarget } from '../../shared/languages.js';
import { MSG, streamRequest } from '../../shared/messages.js';
import { BuiltinError, builtinTranslate, getTranslator, isBuiltinSupported } from '../../shared/builtin/translator.js';
import { collectUnits, sampleText, translationRoots } from './units.js';
import { applyTranslation, isWriting, ourNodes, restoreUnit } from './renderer.js';

const IO_MARGIN = '1200px';
const MO_DEBOUNCE = 250;

/**
 * @param {{ getSettings: () => any, indicator: { showProgress: (done: number, total: number, stats?: any) => void, showIdle: (done: number, stats?: any) => void, showError: (message: string, actions?: Array<{ label: string, run: () => void }>) => void, hide: () => void } }} params
 */
export function createPageTranslator({ getSettings, indicator }) {
  const state = {
    active: false,
    translating: false,
    done: 0,
    total: 0,
    /** @type {PageMode} */
    mode: 'replace',
    engineId: BUILTIN_ENGINE,
    target: 'zh-Hans',
    source: '',
    /** @type {'block' | 'leaf'} */
    granularity: 'leaf',
    runId: 0,
    /** @type {any} */
    translator: null,
    /** 内置引擎的多个翻译器实例（每个实例内部顺序翻译，多开几个并行） */
    /** @type {any[]} */
    translators: [],
    /** @type {any} */
    profile: null,
    /** @type {any[]} */
    queue: [],
    inflight: 0,
    /** @type {Map<string, {text: string, priority: number, targets: Set<any>, queued: boolean}>} */
    pending: new Map(),
    /** @type {Map<string, string>} */
    cache: new Map(),
    /** @type {IntersectionObserver | null} */
    io: null,
    /** @type {MutationObserver | null} */
    mo: null,
    /** @type {Set<any>} */
    units: new Set(),
    /** @type {WeakMap<Element, any>} */
    byElement: new WeakMap(),
    /** @type {WeakMap<Node, any>} */
    byNode: new WeakMap(),
    /** @type {WeakMap<Element, any[]>} */
    byContainer: new WeakMap(),
    moTimer: 0,
    /** @type {Set<AbortController>} */
    aborters: new Set(),
  };

  /** @type {MutationRecord[]} */
  const mutations = [];
  /** @type {Set<Element>} */
  const changedText = new Set();
  const stats = { reason: '', fallback: 0, requests: 0, active: 0, retries: 0, chars: 0, cached: 0, failed: 0 };
  const report = () => indicator.showProgress(state.done, state.total, state.profile ? stats : undefined);

  // 页面进往返缓存（点链接跳走）期间不发请求：Chrome 会关掉端口却不通知网页这一侧，发了也白发
  // （见 shared/messages.js）；后退回来再接着发。监听要在建翻译器时就挂上，保证比各条流的 pagehide 先触发
  let suspended = false;
  window.addEventListener('pagehide', (event) => {
    if (event.persisted) suspended = true;
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && suspended) {
      suspended = false;
      pump();
    }
  });

  // ---------- 注册 ----------

  function register(list) {
    const fresh = [];
    for (const unit of list) {
      if (unit.kind === 'element') {
        if (state.byElement.has(unit.el) || ourNodes.has(unit.el)) continue;
        state.byElement.set(unit.el, unit);
      } else {
        if (unit.nodes.some((/** @type {Node} */ n) => state.byNode.has(n))) continue;
        for (const node of unit.nodes) state.byNode.set(node, unit);
        const siblings = state.byContainer.get(unit.el) || [];
        siblings.push(unit);
        state.byContainer.set(unit.el, siblings);
      }
      state.units.add(unit);
      fresh.push(unit);
    }
    // 两种单位都观察所在的元素（文本节点不能被 IntersectionObserver 观察）
    for (const unit of fresh) state.io?.observe(unit.el);
    return fresh;
  }

  function unregister(unit) {
    unit.job?.targets.delete(unit);
    state.units.delete(unit);
    if (unit.kind === 'element') state.byElement.delete(unit.el);
    else {
      for (const node of unit.nodes) state.byNode.delete(node);
      const siblings = (state.byContainer.get(unit.el) || []).filter((u) => u !== unit);
      if (siblings.length) state.byContainer.set(unit.el, siblings);
      else state.byContainer.delete(unit.el);
    }
    if (!state.byElement.has(unit.el) && !state.byContainer.has(unit.el)) state.io?.unobserve(unit.el);
    if (unit.state) restoreUnit(unit);
  }

  function unregisterWithin(node) {
    for (const unit of [...state.units]) {
      const anchor = unit.kind === 'element' ? unit.el : unit.nodes[0];
      if (node === anchor || node.contains(anchor)) unregister(unit);
    }
  }

  /** 观察到的元素对应的全部单位。 */
  function unitsAt(target) {
    const list = [];
    const elementUnit = state.byElement.get(target);
    if (elementUnit) list.push(elementUnit);
    for (const unit of state.byContainer.get(target) || []) list.push(unit);
    return list;
  }

  // ---------- 排队 ----------

  // 同一轮翻译按原文排队。滚动时节点可以消失或重新挂载，请求和缓存独立于节点。
  function enqueue(unit, priority, schedule = true) {
    if (unit.completed || unit.state?.applied != null) return;
    const text = state.translator ? unit.source.plain : unit.source.text;
    const cached = state.cache.get(text);
    if (cached !== undefined) {
      stats.cached++;
      writeResult(unit, cached);
      return;
    }
    let job = state.pending.get(text);
    if (!job) {
      job = { text, priority, targets: new Set(), queued: true };
      state.pending.set(text, job);
      state.queue.push(job);
      state.total++;
      state.translating = true;
      if (schedule) pump();
    }
    unit.priority = priority;
    job.priority = Math.min(job.priority, priority);
    job.targets.add(unit);
    unit.job = job;
  }

  function isAttached(unit) {
    return state.units.has(unit) && unit.el.isConnected &&
      (unit.kind !== 'run' || unit.nodes.every(node => node.parentNode === unit.el));
  }

  function writeResult(unit, value) {
    if (!isAttached(unit) || unit.completed) return;
    unit.completed = true;
    if (value && value !== unit.source.text && value !== unit.source.plain) applyTranslation(unit, value, state.mode);
  }

  const failures = new Set();

  function finish(job, out, failed = false) {
    if (state.pending.get(job.text) !== job) return;
    const value = String(out ?? '').trim();
    state.pending.delete(job.text);
    // 即使原节点已被虚拟列表移除，也保存结果供下一次挂载使用。
    if (failed) failures.add(job.text);
    else if (value) {
      failures.delete(job.text);
      state.cache.set(job.text, value);
    }
    stats.failed = failures.size;
    for (const unit of job.targets) {
      unit.job = null;
      if (failed) unit.completed = true;
      else writeResult(unit, value);
    }
    state.done++;
    report();
  }

  function takeBatch(maxUnits, maxChars, online) {
    const batch = [];
    let chars = 0;
    while (state.queue.length && batch.length < maxUnits) {
      const job = state.queue[0];
      if (![...job.targets].some(isAttached)) {
        state.queue.shift();
        state.pending.delete(job.text);
        state.total--;
        continue;
      }
      if (batch.length && Boolean(job.manualRetry) !== Boolean(batch[0].manualRetry)) break;
      const alone = online && /\n\s*\n/.test(job.text);
      if (batch.length && (alone || chars + job.text.length > maxChars)) break;
      state.queue.shift();
      job.queued = false;
      batch.push(job);
      chars += job.text.length + (online ? 2 : 0);
      if (alone) break;
    }
    return batch;
  }

  const region = 'article,main,nav,aside,footer,[role="main"],[role="navigation"],[role="article"]';
  const article = 'article,[role="article"]';
  const regionOf = unit => unit.el.closest(region) || document.body || document.documentElement;

  // 同一次调度只遍历一次文档，每个区域只测量一次，避免每发一批都触发布局。
  function articlePlans() {
    const regions = new Map();
    for (const unit of state.units) {
      const root = regionOf(unit);
      if (!regions.has(root)) regions.set(root, []);
      regions.get(root).push(unit);
    }
    const plans = new Map();
    return (root) => {
      if (plans.has(root)) return plans.get(root);
      const units = (regions.get(root) || []).filter(unit => isAttached(unit) &&
        unit.el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) &&
        unit.el.getClientRects().length);
      units.sort((a, b) => a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_PRECEDING ? 1 : -1);
      const texts = units.map(unit => unit.source.text);
      const headings = new Set();
      units.forEach((unit, i) => {
        if (/^H[1-6]$/.test(unit.el.tagName)) headings.add(i);
      });
      const parts = packBatches(texts, undefined, undefined, headings);
      const plan = { units, texts, headings, parts };
      plans.set(root, plan);
      return plan;
    };
  }

  function takeArticleBatch(planFor) {
    while (state.queue.length) {
      const first = state.queue[0];
      const anchor = [...first.targets].find(isAttached);
      if (!anchor) {
        state.queue.shift();
        state.pending.delete(first.text);
        state.total--;
        continue;
      }
      const root = regionOf(anchor);
      const { units, texts, headings, parts } = planFor(root);
      const index = units.indexOf(anchor);
      if (index < 0) {
        // 观察回调和发送之间元素可能被隐藏，重新可见时仍可排队。
        first.targets.delete(anchor);
        anchor.job = null;
        continue;
      }
      const part = parts.find(items => items[0].index <= index && items.at(-1).index >= index);
      const batch = [];
      let start = units.length;
      let end = 0;
      for (const { index: i } of part) {
        const unit = units[i];
        enqueue(unit, first.priority, false);
        if (unit.job?.queued) {
          unit.job.queued = false;
          batch.push(unit.job);
          start = Math.min(start, i);
          end = i + 1;
        }
      }
      // 动态追加时，已翻译的相邻原文只作参考，不重新请求译文。
      const heading = [...headings].filter(i => i <= start).pop();
      const context = {
        title: document.title.slice(0, 250),
        heading: heading == null ? '' : units[heading].source.plain.slice(0, 250),
        ...neighborContext(texts, start, end),
      };
      // 仅合并同一信息流中已触发翻译的完整短帖，保留文章边界。
      if (parts.length === 1 && root.matches(article) && !context.before && !context.after) {
        const feed = root.parentElement?.closest('main,aside,nav,[role="feed"],[role="main"],article');
        const seen = new Set([root]);
        const groups = batch.map(() => 0);
        let chars = batch.reduce((n, job) => n + job.text.length, 0);
        for (const job of state.queue) {
          if (batch.length >= SEGMENT_BATCH_SIZE || chars >= SEGMENT_BATCH_CHARS) break;
          if (!job.queued) continue;
          const next = [...job.targets].find(isAttached);
          if (!next) continue;
          const other = regionOf(next);
          if (seen.has(other) || !other.matches(article)) continue;
          if (other.parentElement?.closest('main,aside,nav,[role="feed"],[role="main"],article') !== feed) continue;
          seen.add(other);
          const plan = planFor(other);
          if (plan.parts.length !== 1) continue;
          const length = plan.texts.reduce((n, text) => n + text.length, 0);
          if (batch.length + plan.units.length > SEGMENT_BATCH_SIZE || chars + length > SEGMENT_BATCH_CHARS) break;
          chars += length;
          for (const unit of plan.units) {
            enqueue(unit, job.priority, false);
            if (!unit.job?.queued) continue;
            unit.job.queued = false;
            batch.push(unit.job);
            groups.push(seen.size - 1);
          }
        }
        if (groups.at(-1)) Object.assign(context, { heading: '', groups });
      }
      state.queue = state.queue.filter(job => job.queued);
      stats.chars += batch.reduce((n, job) => n + job.text.length, 0);
      return { batch, context };
    }
    return { batch: [], context: undefined };
  }

  // 短时间内同屏文字合并发送。新视口有空闲并发槽时无需等待上一屏整批结束。
  let flushTimer = 0;
  const busyTranslators = new Set();
  function pump() {
    if (!state.active || flushTimer) return;
    flushTimer = setTimeout(flush, state.translator ? 0 : 30);
  }

  function flush() {
    flushTimer = 0;
    if (!state.active || suspended) return;
    const online = state.engineId === ONLINE_ENGINE;
    const limit = state.translator ? state.translators.length : online ? 4 : SEGMENT_CONCURRENCY;
    state.queue.sort((a, b) => a.priority - b.priority);
    let planFor;
    while (state.inflight < limit && state.queue.length) {
      const translator = state.translators.find(t => !busyTranslators.has(t));
      if (state.translator && !translator) break;
      let batch;
      let context;
      if (translator) batch = takeBatch(1, Infinity, false);
      else if (online) batch = takeBatch(SEGMENTS_PER_REQUEST, SEGMENT_REQUEST_CHARS, true);
      else if (state.queue[0].manualRetry) {
        batch = takeBatch(8, SEGMENT_BATCH_CHARS, false);
        stats.chars += batch.reduce((sum, job) => sum + job.text.length, 0);
      } else ({ batch, context } = takeArticleBatch(planFor ??= articlePlans()));
      if (!batch.length) break;
      void runBatch(batch, translator, context);
    }
    if (!state.queue.length && !state.inflight) {
      state.translating = false;
      if (state.profile && failures.size) {
        indicator.showError(failures.size + ' 段未翻译 · ' + (stats.reason || '缺少译文'), [
          { label: '补译', run: retryMissing },
          { label: '关闭', run: () => indicator.showIdle(state.done, stats) },
        ]);
      } else if (getSettings().page.showFloatingButton) indicator.showIdle(state.done, state.profile ? stats : undefined);
      else indicator.hide();
    }
  }

  function retryMissing() {
    if (!state.active || !failures.size) return;
    const previous = new Set(failures);
    failures.clear();
    stats.failed = 0;
    stats.reason = '';
    for (const unit of state.units) {
      if (!previous.has(unit.source.text) || !isAttached(unit) || unit.state?.applied != null) continue;
      unit.completed = false;
      const alreadyQueued = state.pending.has(unit.source.text);
      enqueue(unit, 0);
      if (unit.job && !alreadyQueued) {
        unit.job.manualRetry = true;
        state.done--;
        state.total--;
      }
    }
    report();
    pump();
  }

  const BUILTIN_INSTANCES = 3;
  let builtinFailures = 0;

  /** 流被掐断后，同一段文字最多重发几次 */
  const MAX_RESENDS = 1;

  /**
   * 流没走到头就断了（页面被存进往返缓存、后台重启、接口出错）：还没完成的段放回队列重发，
   * 这样从往返缓存退回来时翻译能接着跑完，而不是整轮报失败。重发过还不行的段按失败处理。
   * @returns {number} 重排了几段
   */
  function resend(jobs) {
    let resent = 0;
    for (const job of jobs) {
      if (job.queued || state.pending.get(job.text) !== job) continue;
      job.resent = (job.resent || 0) + 1;
      if (job.resent > MAX_RESENDS) finish(job, '', true);
      else {
        job.queued = true;
        state.queue.push(job);
        resent++;
      }
    }
    return resent;
  }

  async function runBatch(batch, translator, context) {
    state.inflight++;
    if (translator) busyTranslators.add(translator);
    const runId = state.runId;
    const stale = () => !state.active || runId !== state.runId;
    const online = state.engineId === ONLINE_ENGINE;
    const controller = new AbortController();
    state.aborters.add(controller);
    // 流有没有走到头（收到 result）；这批里还没报完的在途请求数（被掐断时要从统计里扣掉）
    let settled = false;
    let activeSeen = 0;
    try {
      if (translator) {
        const out = await builtinTranslate(translator, batch[0].text, { signal: controller.signal });
        if (!stale()) {
          builtinFailures = 0;
          finish(batch[0], out);
        }
        return;
      }
      const events = streamRequest(
        MSG.TRANSLATE_SEGMENTS,
        { segments: batch.map(job => job.text), context, engine: online ? ONLINE_ENGINE : state.profile.id, target: state.target },
        { signal: controller.signal },
      );
      for await (const event of events) {
        if (stale()) return;
        if (event.type === 'blocked') {
          const reason = event.status === 429 ? '模型接口限流或额度不足' : '请检查模型密钥及权限';
          const engineId = state.engineId;
          const mode = state.mode;
          state.runId++;
          state.translating = false;
          state.io?.disconnect();
          state.mo?.disconnect();
          clearTimeout(state.moTimer);
          clearTimeout(flushTimer);
          state.queue = [];
          state.inflight = 0;
          stats.active = 0;
          stats.reason = reason;
          for (const request of state.aborters) request.abort();
          indicator.showError(reason + ' (HTTP ' + event.status + ')', [
            { label: '重试', run: () => void start({ engineId, mode }) },
            { label: '还原', run: () => void stop() },
          ]);
          return;
        }
        if (event.type === 'fallback') {
          stats.fallback += event.count;
          report();
        }
        if (event.type === 'issue') stats.reason = event.reason;
        if (event.type === 'incomplete' && !stats.reason) stats.reason = '译文缺失或格式不匹配';
        if (event.type === 'request') {
          stats.active += event.active ? 1 : -1;
          activeSeen += event.active ? 1 : -1;
          if (event.active) stats.requests++;
          if (event.retry) stats.retries++;
          report();
        }
        if (event.type === 'item' && batch[event.index]) {
          finish(batch[event.index], event.text, event.failed);
        }
        if (event.type === 'result') {
          settled = true;
          batch.forEach((job, i) => finish(job, event.results?.[i]));
        }
      }
    } catch (err) {
      if (stale() || controller.signal.aborted) return;
      if (translator) {
        if (++builtinFailures >= 10) return stopWith(`内置翻译连续失败：${err?.message || err}`);
        await new Promise(resolve => setTimeout(resolve, 300 * builtinFailures));
      } else if (!resend(batch)) {
        return stopWith(`${online ? '在线翻译失败' : 'AI 翻译失败'}：${err.message}`);
      }
    } finally {
      state.aborters.delete(controller);
      if (!stale()) {
        state.inflight--;
        if (translator) busyTranslators.delete(translator);
        // 没收到 result 就断了：catch 里已经重排过的段跳过，其余（流悄悄关掉、没抛错）在这里重排
        if (!translator && !settled) {
          stats.active -= activeSeen;
          resend(batch);
        }
        for (const job of batch) if (!job.queued) finish(job, '');
        if (!flushTimer) flush();
      }
    }
  }

  // ---------- 启动 / 停止 ----------

  async function reset() {
    state.runId += 1;
    for (const controller of state.aborters) controller.abort();
    state.aborters.clear();
    clearTimeout(state.moTimer);
    clearTimeout(flushTimer);
    flushTimer = 0;
    state.io?.disconnect();
    state.mo?.disconnect();
    for (const unit of state.units) if (unit.state) restoreUnit(unit);
    state.units.clear();
    // 登记表也要清掉：否则下一轮启动时，上一轮登记过的元素会被当成“已登记”跳过
    state.byElement = new WeakMap();
    state.byNode = new WeakMap();
    state.byContainer = new WeakMap();
    state.cache.clear();
    failures.clear();
    state.queue = [];
    state.inflight = 0;
    busyTranslators.clear();
    builtinFailures = 0;
    state.pending.clear();
    mutations.length = 0;
    changedText.clear();
    state.moTimer = 0;
    for (const key of Object.keys(stats)) stats[key] = 0;
    stats.reason = '';
    state.done = 0;
    state.total = 0;
    state.translating = false;
    indicator.hide();
  }

  function stopWith(message) {
    reset().then(() => {
      state.active = false;
      indicator.showError(message, [
        { label: '重试', run: () => void start() },
        { label: '关闭', run: () => indicator.hide() },
      ]);
    });
  }

  /** @param {{ mode?: PageMode, engineId?: string }} [overrides] */
  async function start(overrides = {}) {
    const settings = getSettings();
    await reset();
    const runId = state.runId;
    state.active = true;
    state.mode = overrides.mode || settings.page.mode;
    state.engineId = overrides.engineId || settings.page.engine;
    const engine = resolveEngine(settings, state.engineId);
    state.profile = engine?.kind === 'ai' ? engine.profile : null;
    state.translator = null;
    state.translators = [];
    // AI 看得懂占位符，整段带格式翻译；纯文本进出的引擎细分到叶子，免得把链接合并丢
    state.granularity = engine?.kind === 'ai' ? 'block' : 'leaf';
    report();

    // 页面语言：按字符集粗判，判断不出再看页面自己声明的。不用 Chrome 的语种识别——它的模型组件
    // 要联网下载，下载不了时会一直等着，整页翻译就迟迟不动。
    // 粗判从严（汉字不比拉丁字母少才认中文）：英文页面夹两行中文很常见，判成中文就会整页改译成英文
    const roots = translationRoots(document, location);
    const sample = roots.map((root) => sampleText(root)).join(' ').trim();
    const declared = normalize(document.documentElement.lang);
    const guess = guessLanguage(sample, 1) || declared;
    state.source = guess;
    // 中文页面遇上“译成中文”就译成英文；判断不出语言时按设置的目标语言来
    state.target = resolveTarget(guess, settings.targetLanguage, settings.altTargetLanguage);

    if (!engine) return stopWith('还没有可用的翻译引擎：请在设置里选择一个');
    if (engine.kind === 'builtin') {
      if (!isBuiltinSupported()) return stopWith('这个页面不支持 Chrome 内置翻译（http 页面等），请改用必应在线翻译或 AI 模型');
      const options = { source: guess, target: state.target, sampleText: sample, allowDownload: false };
      try {
        state.translator = await getTranslator(options);
      } catch (err) {
        if (runId !== state.runId) return;
        if (err instanceof BuiltinError && err.code === 'NEEDS_DOWNLOAD') return needDownload(guess, sample);
        return stopWith(err.message);
      }
      // 多开几个实例并行翻（语言包已经有了，再建实例很快；建不了就只用一个）
      state.translators = [state.translator];
      for (let slot = 1; slot < BUILTIN_INSTANCES; slot++) {
        if (runId !== state.runId) return;
        try {
          state.translators.push(await getTranslator({ ...options, slot }));
        } catch {
          break;
        }
      }
    }
    // 第二目标语言也和页面语言相同（用户把两者设成了一样）：没得翻
    if (guess && isSameLanguage(guess, state.target)) return stopWith('这个页面已经是目标语言了');

    state.io = new IntersectionObserver(onIntersect, { rootMargin: IO_MARGIN });
    state.mo = new MutationObserver(scheduleMutations);
    for (const root of roots) {
      state.mo.observe(root, { childList: true, subtree: true, characterData: true });
      register(collectUnits(root, { granularity: state.granularity }));
    }
    if (!state.units.size) return stopWith('页面上没有找到可以翻译的文字');
  }

  function normalize(tag) {
    const t = String(tag || '').trim().toLowerCase().replace('_', '-');
    if (t.startsWith('zh')) return /tw|hant|hk/.test(t) ? 'zh-Hant' : 'zh-Hans';
    return t ? t.split('-')[0] : '';
  }

  /** 语言包没下载：给一个下载按钮（点击是用户手势，内置 API 才允许下载），也可以直接改用在线翻译。 */
  function needDownload(guess, sample) {
    /** @type {Array<{ label: string, run: () => void }>} */
    const actions = [
      { label: '改用必应在线翻译', run: () => void start({ engineId: ONLINE_ENGINE }) },
      {
        label: '下载语言包',
        run: () => {
          getTranslator({
            source: guess,
            target: state.target,
            sampleText: sample,
            onProgress: (ratio) => indicator.showError(`下载语言包中 ${Math.round(ratio * 100)}%`, [{ label: '改用必应在线翻译', run: () => void start({ engineId: ONLINE_ENGINE }) }]),
          })
            .then(() => start())
            .catch((err) => indicator.showError(`语言包下载失败：${err.message}。可以改用必应在线翻译（不需要语言包）`, actions.slice(0, 1)));
        },
      },
    ];
    const profile = getSettings().ai.profiles[0];
    if (profile) actions.push({ label: '改用 AI', run: () => void start({ engineId: profile.id }) });
    reset().then(() => {
      state.active = false;
      indicator.showError('Chrome 内置翻译首次使用需要下载语言包', actions);
    });
  }

  async function stop() {
    await reset();
    state.active = false;
  }

  /** 弹窗 / 悬浮球改了显示方式或引擎（设置由调用方保存）。 */
  function configure(/** @type {{ mode?: PageMode, engineId?: string }} */ { mode, engineId } = {}) {
    if (mode && mode !== state.mode) {
      state.mode = mode;
      if (state.active) {
        for (const unit of state.units) if (unit.state?.applied != null) applyTranslation(unit, unit.state.applied, mode);
      }
    }
    if (engineId && engineId !== state.engineId) {
      if (state.active) start({ engineId, mode: state.mode });
      else state.engineId = engineId;
    }
  }

  /** 悬浮球菜单操作：先存设置再应用。 */
  async function act(action, value) {
    if (action === 'mode') {
      await updateSettings({ page: { mode: value } });
      configure({ mode: /** @type {PageMode} */ (value) });
    } else if (action === 'engine') {
      await updateSettings({ page: { engine: value } });
      configure({ engineId: value });
    } else if (action === 'restore') {
      stop();
    } else if (action === 'settings') {
      chrome.runtime.openOptionsPage();
    }
  }

  function toggle(overrides) {
    if (state.active) return stop().then(() => getState());
    return start(overrides).then(() => getState());
  }

  function getState() {
    // 没在翻译时，显示方式 / 引擎 / 目标语言以当前设置为准
    const current = getSettings();
    return {
      active: state.active,
      translating: state.translating || state.queue.length > 0 || state.inflight > 0,
      aiStats: state.profile ? { ...stats } : undefined,
      done: state.done,
      total: state.total,
      mode: state.active ? state.mode : current.page.mode,
      engine: state.active ? state.engineId : current.page.engine,
      source: state.source,
      target: state.active ? state.target : current.targetLanguage,
      granularity: state.granularity,
    };
  }

  /** 排错用：每个单位的来源与状态。 */
  function debugUnits() {
    return [...state.units].map((unit) => ({
      el: unit.kind === 'element' ? unit.el : unit.el,
      kind: unit.kind,
      source: unit.source.plain.slice(0, 40),
      applied: unit.state?.applied == null ? null : String(unit.state.applied).slice(0, 40),
      queued: Boolean(unit.job?.queued),
    }));
  }

  // ---------- 滚动到附近才翻译 ----------

  /** @param {IntersectionObserverEntry[]} entries */
  function onIntersect(entries) {
    if (!state.active) return;
    let queued = false;
    for (const entry of entries) {
      const target = /** @type {Element} */ (entry.target);
      const units = unitsAt(target);
      if (!units.length) {
        state.io?.unobserve(target);
        continue;
      }
      if (!entry.isIntersecting) {
        // 只调整尚未发送的任务，已发出的请求继续执行。
        for (const unit of units) {
          unit.priority = 2;
          if (unit.job?.queued) unit.job.priority = Math.min(...[...unit.job.targets].map(t => t.priority));
        }
        continue;
      }
      const rect = entry.intersectionRect;
      const inViewport = rect.top < window.innerHeight && rect.bottom > 0;
      for (const unit of units) {
        const before = state.queue.length;
        enqueue(unit, inViewport ? 0 : 1);
        queued = queued || state.queue.length > before;
      }
    }
    if (queued) report();
  }

  // ---------- 动态内容 ----------

  /** @param {MutationRecord[]} records */
  function scheduleMutations(records) {
    if (!state.active || isWriting()) return;
    const payload = [];
    for (const record of records) {
      // 虚拟列表可能复用同一个元素。立即解除旧文字和节点的关联，避免迟到的译文覆盖新文字。
      const target = record.target;
      const parent = target instanceof Element ? target : target.parentElement;
      if (!parent || ourNodes.has(parent)) continue;
      const textChanged = record.type === 'characterData' ||
        [...record.addedNodes, ...record.removedNodes].some(n => n.nodeType === 3);
      if (textChanged) {
        for (const unit of unitsAt(parent)) {
          if (unit.kind === 'run' && !unit.nodes.includes(target) && unit.nodes.every(n => n.parentNode === parent)) continue;
          // 网页已经写入新的原文，不能把暂存的旧原文还原到这里。
          unit.state?.transEl?.remove();
          unit.state = null;
          unregister(unit);
          changedText.add(parent);
        }
      }
      if (record.type === 'childList' && !isOurRecord(record)) payload.push(record);
    }
    if (!payload.length && !changedText.size) return;
    // 连续滚动时保留每次变化，固定间隔处理，避免一直推迟或只处理最后一次。
    for (const record of payload) mutations.push(record);
    if (state.moTimer) return;
    state.moTimer = setTimeout(() => {
      state.moTimer = 0;
      handleMutations(mutations.splice(0));
    }, MO_DEBOUNCE);
  }

  /** @param {MutationRecord} record */
  function isOurRecord(record) {
    const target = /** @type {Node} */ (record.target);
    if (!(target instanceof Element)) return false;
    if (ourNodes.has(target) || target.hasAttribute('data-lt-trans')) return true;
    return [...record.addedNodes, ...record.removedNodes].every(
      (n) => n.nodeType !== 1 || ourNodes.has(n) || (/** @type {Element} */ (n)).hasAttribute('data-lt-trans'),
    );
  }

  /** @param {MutationRecord[]} records */
  function handleMutations(records) {
    if (!state.active) return;
    /** @type {Element[]} */
    const added = [...changedText];
    changedText.clear();
    for (const record of records) {
      for (const node of record.removedNodes) if (node.nodeType === 1) unregisterWithin(node);
      for (const node of record.addedNodes) {
        const addedElement = /** @type {Element} */ (node);
        if (node.nodeType === 1 && !ourNodes.has(addedElement) && !addedElement.hasAttribute('data-lt-trans')) added.push(addedElement);
      }
    }
    if (added.length) {
      const units = [...new Set(added)].filter(node => node.isConnected).flatMap((node) => collectUnits(node, { granularity: state.granularity }));
      for (const unit of register(units)) {
        // 已经在视口里的新内容直接排队，其余等 IntersectionObserver
        const box = unit.el.getBoundingClientRect();
        if (box.top < window.innerHeight && box.bottom > 0) enqueue(unit, 0);
      }
    }
  }

  return { start, stop, toggle, configure, act, getState, debugUnits };
}
