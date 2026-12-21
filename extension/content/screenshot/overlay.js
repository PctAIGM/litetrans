/**
 * 截图框选遮罩：全屏盖住页面，显示截图，拖拽框出区域后裁剪成 data URL。
 * 截图是按设备像素截的，显示时缩放到视口大小，裁剪时再乘回比例。
 */

import { createShadowHost } from '../ui.js';

const OVERLAY_CSS = `
:host { all: initial; }
.root {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  cursor: crosshair;
  user-select: none;
}
.img { position: absolute; left: 0; top: 0; pointer-events: none; }
.box {
  position: absolute;
  border: 2px solid #4f6bf5;
  box-shadow: 0 0 0 100000px rgba(0, 0, 0, 0.45);
  pointer-events: none;
  display: none;
}
.size {
  position: absolute;
  transform: translateY(-130%);
  background: #1f2430;
  color: #fff;
  padding: 2px 8px;
  border-radius: 4px;
  font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  white-space: nowrap;
  pointer-events: none;
  display: none;
}
.hint {
  position: absolute;
  left: 50%;
  top: 16px;
  transform: translateX(-50%);
  background: rgba(31, 36, 48, 0.92);
  color: #fff;
  padding: 8px 16px;
  border-radius: 999px;
  font: 13px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
  pointer-events: none;
  white-space: nowrap;
}
`;

/**
 * @param {{ onDone: (params: { dataUrl: string, sourceTabId?: number }) => void, onClose: () => void }} params
 */
export function createScreenshotOverlay({ onDone, onClose }) {
  /** @type {{ host: HTMLElement, sourceTabId?: number } | null} */
  let current = null;

  function cleanup() {
    if (!current) return;
    current.host.remove();
    document.removeEventListener('keydown', onKey, true);
    current = null;
    onClose();
  }

  function onKey(event) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cleanup();
    }
  }

  /** @param {string} dataUrl @param {number} [sourceTabId] */
  function show(dataUrl, sourceTabId) {
    cleanup();
    const { host, shadow } = createShadowHost('div', {}, OVERLAY_CSS);
    const width = window.innerWidth;
    const height = window.innerHeight;

    const root = document.createElement('div');
    root.className = 'root';
    const img = document.createElement('img');
    img.className = 'img';
    img.alt = '';
    img.src = dataUrl;
    img.style.width = `${width}px`;
    img.style.height = `${height}px`;
    const box = document.createElement('div');
    box.className = 'box';
    const size = document.createElement('div');
    size.className = 'size';
    const hint = document.createElement('div');
    hint.className = 'hint';
    hint.textContent = '拖拽框选要翻译的区域，Esc 取消';
    root.append(img, box, size, hint);
    shadow.appendChild(root);
    document.documentElement.appendChild(host);
    document.addEventListener('keydown', onKey, true);
    current = { host, sourceTabId };

    /** @type {{ x: number, y: number } | null} */
    let origin = null;
    const scale = () => img.naturalWidth / width;

    const paint = (a, b) => {
      const left = Math.min(a.x, b.x);
      const top = Math.min(a.y, b.y);
      const w = Math.abs(a.x - b.x);
      const h = Math.abs(a.y - b.y);
      Object.assign(box.style, { display: 'block', left: `${left}px`, top: `${top}px`, width: `${w}px`, height: `${h}px` });
      size.style.display = 'block';
      size.style.left = `${left}px`;
      size.style.top = `${top}px`;
      const s = scale();
      size.textContent = `${Math.round(w)} × ${Math.round(h)}${s !== 1 ? `（${Math.round(w * s)} × ${Math.round(h * s)} 像素）` : ''}`;
    };

    root.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      event.preventDefault();
      origin = { x: event.clientX, y: event.clientY };
      paint(origin, origin);
      root.setPointerCapture?.(event.pointerId);
    });
    root.addEventListener('pointermove', (event) => {
      if (!origin) return;
      event.preventDefault();
      paint(origin, { x: event.clientX, y: event.clientY });
    });
    root.addEventListener('pointerup', (event) => {
      if (!origin) return;
      event.preventDefault();
      const end = { x: event.clientX, y: event.clientY };
      const start = origin;
      origin = null;
      if (Math.abs(end.x - start.x) < 5 || Math.abs(end.y - start.y) < 5) {
        // 只是点了一下：当作没选，继续框选
        box.style.display = 'none';
        size.style.display = 'none';
        return;
      }
      crop(img, scale(), {
        left: Math.round(Math.min(start.x, end.x)),
        top: Math.round(Math.min(start.y, end.y)),
        w: Math.round(Math.abs(end.x - start.x)),
        h: Math.round(Math.abs(end.y - start.y)),
      });
    });
  }

  /**
   * @param {HTMLImageElement} img
   * @param {number} s 设备像素比例
   * @param {{ left: number, top: number, w: number, h: number }} rect 视口坐标
   */
  function crop(img, s, rect) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(rect.w * s));
    canvas.height = Math.max(1, Math.round(rect.h * s));
    const context = canvas.getContext('2d');
    if (!context) return cleanup();
    context.drawImage(img, rect.left * s, rect.top * s, canvas.width, canvas.height, 0, 0, canvas.width, canvas.height);
    let dataUrl = '';
    try {
      dataUrl = canvas.toDataURL('image/png');
    } catch {
      // 画布被污染等情况：放弃
    }
    const sourceTabId = current?.sourceTabId;
    cleanup();
    if (dataUrl) onDone({ dataUrl, sourceTabId });
  }

  return { show, cancel: cleanup, isOpen: () => Boolean(current) };
}
