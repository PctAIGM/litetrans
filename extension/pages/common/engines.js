/**
 * 页面共用的下拉选项。
 */

import { LANGUAGES } from '../../shared/languages.js';
import { aiModels, BUILTIN_ENGINE, ONLINE_ENGINE } from '../../shared/settings.js';

export function languageOptions() {
  return LANGUAGES.map((l) => ({ value: l.code, label: l.label }));
}

/** 把引擎 id 变成下拉里的选项（弹窗、工作台等自己拼下拉时用）。 */
export const ONLINE_LABEL = '必应在线翻译（免费，无需配置）';

/**
 * 翻译引擎选项：必应在线 + Chrome 内置 + 各个 AI 模型档案。
 * @param {any} settings
 * @param {{ builtinSupported?: boolean, builtinLabel?: string }} [options]
 */
export function engineOptions(settings, { builtinSupported = true, builtinLabel = 'Chrome 内置翻译（离线）' } = {}) {
  /** @type {Array<{ value: string, label: string, disabled?: boolean }>} */
  const options = [{ value: ONLINE_ENGINE, label: ONLINE_LABEL }];
  options.push({ value: BUILTIN_ENGINE, label: builtinSupported ? builtinLabel : `${builtinLabel}（当前不可用）`, disabled: !builtinSupported });
  for (const profile of aiModels(settings)) {
    options.push({ value: profile.id, label: `AI · ${profile.name}${profile.model ? `（${profile.model}）` : ''}` });
  }
  return options;
}

/** 只列出勾选了“支持图片”的档案。 */
export function visionProfileOptions(settings) {
  return aiModels(settings).filter((p) => p.supportsVision).map((p) => ({ value: p.id, label: `${p.name}（${p.model || '未填模型'}）` }));
}

/** 截图识别方式的选项：本地离线（默认、免费）+ 各个支持图片的 AI 档案（更准，但花额度）。 */
export function ocrOptions(settings) {
  return [{ value: 'local', label: '本地离线识别（免费）' }, ...visionProfileOptions(settings).map((o) => ({ ...o, label: `AI · ${o.label}` }))];
}
