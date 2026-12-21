// 草稿通过 storage.local 传递，给 Base64 膨胀、设置和缓存留出空间。
const MAX_BYTES = 4 * 1024 * 1024;

/** @param {HTMLImageElement | ImageBitmap} image */
export async function encodeImage(image, width, height) {
  if (!width || !height) throw new Error('图片还没加载完成');
  const scale = Math.min(1, 8192 / Math.max(width, height), Math.sqrt(8000000 / (width * height)));
  const canvas = new OffscreenCanvas(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(height * scale)));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('无法读取图片');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
  // 优先无损保留文字边缘。大照片改用 JPEG，避免超过草稿限额。
  let blob = await canvas.convertToBlob();
  for (const quality of [0.92, 0.75, 0.55]) {
    if (blob.size <= MAX_BYTES) break;
    blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
  }
  if (blob.size > MAX_BYTES) throw new Error('图片过大');
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.readAsDataURL(blob);
  });
}
