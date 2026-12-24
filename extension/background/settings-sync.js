/**
 * 设置同步：登录同一个 Chrome 账号并开启同步的设备之间，设置保持一致（含 API 密钥）。
 *
 * 本机 chrome.storage.local 里的 settings 仍是唯一的读写入口（见 shared/settings.js）。后台在本机改动后
 * 把整份设置镜像到 chrome.storage.sync；其他设备的改动到了这里再写回 local，页面和内容脚本照常收 onChanged。
 * sync 单条上限 8 KB，所以按块存，块齐全且 id 一致才算一份完整的设置。
 */

import { SETTINGS_KEY } from '../shared/settings.js';

const CHUNK_PREFIX = 'settings#';
/** 上一次没能推上去时做的记号：下次后台启动再推 */
const DIRTY_KEY = 'settingsSyncDirty';
/** chrome.storage.sync 单条上限 8192 字节。块放进 sync 时还要再转义一次（体积最多翻倍），所以留足余量。 */
export const SYNC_CHUNK_BYTES = 3500;

/**
 * 把文本切成每块不超过 maxBytes（按 UTF-8 字节算）的几段，不切断字符。
 * @param {string} text
 * @param {number} [maxBytes]
 * @returns {string[]}
 */
export function splitForSync(text, maxBytes = SYNC_CHUNK_BYTES) {
  const chunks = [];
  let current = '';
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0);
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (current && bytes + size > maxBytes) {
      chunks.push(current);
      current = '';
      bytes = 0;
    }
    current += char;
    bytes += size;
  }
  if (current) chunks.push(current);
  return chunks;
}

/**
 * 把设置文本打包成 sync 区域的条目。每次打包换一个 id：读取时要求块齐全且 id 一致，
 * 读到一半的（或两台设备的块混在一起的）内容就不会被当成完整的设置。
 * @param {string} text
 * @param {Record<string, any>} [current] sync 区域里现有的条目；多出来的旧块在这里清空
 * @returns {Record<string, any>}
 */
export function packSettings(text, current = {}) {
  const chunks = splitForSync(text);
  const id = Math.random().toString(36).slice(2, 10);
  /** @type {Record<string, any>} */
  const items = {};
  chunks.forEach((chunk, index) => {
    items[CHUNK_PREFIX + index] = { id, n: chunks.length, text: chunk };
  });
  for (const key of Object.keys(current)) {
    if (key.startsWith(CHUNK_PREFIX) && !(key in items)) items[key] = '';
  }
  return items;
}

const isChunk = (value) =>
  value !== null && typeof value === 'object' &&
  typeof value.id === 'string' && typeof value.text === 'string' && Number.isInteger(value.n) && value.n > 0;

/**
 * 从 sync 区域的全部条目里还原设置；不完整（块没到齐、id 不一致、不是对象）时返回 null。
 * @param {Record<string, any>} data
 * @returns {any | null}
 */
export function unpackSettings(data) {
  const first = data[CHUNK_PREFIX + '0'];
  if (!isChunk(first)) return null;
  const parts = [first.text];
  for (let i = 1; i < first.n; i++) {
    const chunk = data[CHUNK_PREFIX + i];
    if (!isChunk(chunk) || chunk.id !== first.id || chunk.n !== first.n) return null;
    parts.push(chunk.text);
  }
  try {
    const settings = JSON.parse(parts.join(''));
    return settings !== null && typeof settings === 'object' && !Array.isArray(settings) ? settings : null;
  } catch {
    return null;
  }
}

/**
 * 建立同步：监听两个存储区域，按下面的规则让两边保持一致。
 *
 * - 本机的 settings 变了 → 推到 sync（推不上去就做个记号，下次后台启动再推）
 * - sync 里的块变了、而且不是自己刚推上去的 → 写回本机
 * - 后台启动时 sync 里还没有完整的设置 → 把本机的推上去（刚升级到带同步的版本，或在别的设备上卸载过）
 * - 后台启动时本机没有设置、sync 里有 → 直接用（刚装好的电脑）
 *
 * 启动时如果两边都有、但不一样，分不出谁更新，就不动：改动总会带着事件过来。
 *
 * @param {{
 *   local: Pick<chrome.storage.StorageArea, 'get' | 'set' | 'remove'>,
 *   sync: Pick<chrome.storage.StorageArea, 'get' | 'set'>,
 *   subscribe: (listener: (changes: Record<string, chrome.storage.StorageChange>, area: string) => void) => void,
 * }} areas
 */
export function createSettingsSync({ local, sync, subscribe }) {
  /** 要处理的方向：本机变了、sync 变了（其中有没有块被删掉）、或刚启动 */
  let pending = { local: false, sync: false, removed: false, start: true };
  /** @type {Promise<void> | null} 正在进行的这一轮 */
  let running = null;
  /** 本进程里最近一次推上去的设置文本，用来认出自己的回声 */
  let lastPushed = '';
  let dirty = false;

  const hasPending = () => pending.local || pending.sync || pending.start;

  async function reconcile() {
    const round = pending;
    pending = { local: false, sync: false, removed: false, start: false };
    const [stored, data] = await Promise.all([local.get([SETTINGS_KEY, DIRTY_KEY]), sync.get(null)]);
    const current = isPlainObject(stored[SETTINGS_KEY]) ? stored[SETTINGS_KEY] : null;
    dirty = stored[DIRTY_KEY] === true;
    const remote = unpackSettings(data);
    // 两边一致（包括自己刚推上去的回声）
    if (remote && current && JSON.stringify(remote) === JSON.stringify(current)) return;
    if (round.sync && remote && JSON.stringify(remote) !== lastPushed) {
      // 其他设备改了，或者这台电脑上还没有设置、那边推过来的
      await local.set({ [SETTINGS_KEY]: remote });
      return;
    }
    if ((round.local || dirty) && current) return push(current, data);
    if (!remote && current && (round.start || round.removed)) {
      // sync 里没有完整的设置（刚升级，或在别的设备上卸载过）：本机有就补上
      return push(current, data);
    }
    if (round.start && remote && !current) await local.set({ [SETTINGS_KEY]: remote });
  }

  /** 把本机的设置推到 sync。推不上去（比如被 Chrome 限速）不影响本机使用：记一下，下次后台启动再推。 */
  async function push(settings, data) {
    const text = JSON.stringify(settings);
    try {
      await sync.set(packSettings(text, data));
      lastPushed = text;
      if (dirty) {
        dirty = false;
        await local.remove(DIRTY_KEY);
      }
    } catch (err) {
      dirty = true;
      console.warn('设置没能同步到其他电脑', err);
      await local.set({ [DIRTY_KEY]: true }).catch(() => {});
    }
  }

  function kick() {
    if (running) return;
    running = (async () => {
      try {
        do {
          await reconcile();
        } while (hasPending());
      } catch (err) {
        console.warn('设置同步出错', err);
      }
      running = null;
      // 收尾的最后一步又来了事件：再跑一轮
      if (hasPending()) kick();
    })();
  }

  subscribe((changes, area) => {
    if (area === 'local') {
      if (changes[SETTINGS_KEY]) pending.local = true;
    } else if (area === 'sync') {
      for (const [key, change] of Object.entries(changes)) {
        if (!key.startsWith(CHUNK_PREFIX)) continue;
        pending.sync = true;
        if (change.newValue === undefined) pending.removed = true;
      }
    }
    if (hasPending()) kick();
  });
  kick();

  return {
    /** 等排着的这一轮处理完（测试用）。 */
    async settled() {
      while (running) await running;
    },
  };
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
