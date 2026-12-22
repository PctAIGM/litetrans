const DRAFT_KEY = 'workbench:draft';
const WORKBENCH_URL = chrome.runtime.getURL('pages/workbench/index.html');

// ---------- 翻译面板 ----------

/** 标签页的基本信息（给面板“重新框选”用）。 */
async function tabInfo(tabId) {
  if (!tabId) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab.id === undefined ? null : { id: tab.id, windowId: tab.windowId, url: tab.url || '' };
  } catch {
    return null;
  }
}

/**
 * 把要翻译的内容存成草稿并打开独立标签页版的面板（已打开则复用那个标签页）。
 * 文本走 storage 而不是 URL，避免太长。
 */
export async function openWorkbenchTab(draft = {}) {
  // 从浮窗转到新标签页时单独传递快照，不覆盖已打开的翻译页，也不把正文放进 URL。
  if (draft.snapshot) {
    const id = crypto.randomUUID();
    const key = 'workbench:view:' + id;
    await chrome.storage.session.set({ [key]: draft.snapshot });
    try {
      const tab = await chrome.tabs.create({ url: WORKBENCH_URL + '?view=' + id });
      return tab.id;
    } catch (err) {
      await chrome.storage.session.remove(key);
      throw err;
    }
  }
  const data = {
    text: String(draft.text || ''),
    image: String(draft.image || ''),
    sourceTab: draft.sourceTab || (draft.sourceTabId ? await tabInfo(draft.sourceTabId) : null),
    createdAt: Date.now(),
  };
  await chrome.storage.local.set({ [DRAFT_KEY]: data });
  const existing = await chrome.tabs.query({ url: WORKBENCH_URL });
  if (existing[0]?.id !== undefined) {
    const tab = existing[0];
    await chrome.tabs.update(tab.id, { active: true });
    if (tab.windowId !== undefined) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
    return tab.id;
  }
  const tab = await chrome.tabs.create({ url: WORKBENCH_URL });
  return /** @type {number} */ (tab.id);
}
