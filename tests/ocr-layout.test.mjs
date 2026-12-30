import test from 'node:test';
import assert from 'node:assert/strict';
import { ocrLines, ocrStats, ocrTextSize, ocrUpscale, rebuildOcrText, recognizeLayout } from '../extension/shared/ocr-layout.js';

// ---------- 拼假的 Tesseract 结果（坐标单位：像素，行高 40） ----------

const word = (text, x0, y0, x1, y1, confidence = 95) => ({ text, bbox: { x0, y0, x1, y1 }, confidence });
/** 把一句文字从 startX 开始、每字 32 像素宽铺成一行词。 */
function text(startX, y, string, { charWidth = 32 } = {}) {
  return [...string].map((ch, i) => word(ch, startX + i * charWidth, y, startX + (i + 1) * charWidth, y + 30));
}
function line(words, rowHeight = 40) {
  const boxes = words.map((w) => w.bbox);
  return {
    words,
    bbox: {
      x0: Math.min(...boxes.map((b) => b.x0)),
      y0: Math.min(...boxes.map((b) => b.y0)),
      x1: Math.max(...boxes.map((b) => b.x1)),
      y1: Math.max(...boxes.map((b) => b.y1)),
    },
    rowAttributes: { rowHeight },
  };
}
const para = (...lines) => ({ lines });
const block = (...paragraphs) => ({ paragraphs, blocktype: 1, bbox: paragraphs[0].lines[0].bbox });
/** 一段折行的正文：首行缩进、中间行顶满、末行短（每字 32 像素）。 */
function paragraph(startY, lines, { left = 80, right = 1440, indent = 64, pitch = 58 } = {}) {
  const rows = lines.map((t, i) => line(text(i === 0 ? left + indent : left, startY + i * pitch, t, {
    charWidth: i === lines.length - 1 ? 32 : (right - left - (i === 0 ? indent : 0)) / t.length,
  })));
  return block(para(...rows));
}

const P1 = '随着深度学习模型在各类业务场景中的广泛落地，如何把训练好的模型高效地部署到生产环境';
const P2 = '已经成为工程团队必须面对的问题。模型体积、推理延迟和硬件成本之间往往相互制约，需';
const P3 = '要结合具体场景做权衡。';
const Q1 = '在实际项目中，我们通常会先建立一套基准测试流程，用来衡量不同优化手段带来的收益。';
const Q2 = '没有度量就没有优化，这句话在模型部署领域同样适用。基准测试应该覆盖不同的输入长度和并';
const Q3 = '发度，并且要在目标硬件上运行。';

test('本地 OCR 版式重建：折行的段落接成一段，标题、段落之间空行', async () => {
  const first = paragraph(259, [P1, P2, P3]);
  const second = paragraph(459, [Q1, Q2, Q3]);
  // 第二段的末行被 Tesseract 拆到了另一块：上一行顶到右边线，要并回去
  const [lastLine] = second.paragraphs[0].lines.splice(2, 1);
  const blocks = [
    block(para(line(text(81, 79, '深度学习模型的部署与优化实践'), 70))),
    block(para(line(text(80, 166, '技术分享.2026年12月阅读8分钟'), 32))),
    first,
    second,
    block(para(lastLine)),
    block(para(line(text(81, 689, '常见的优化手段'), 50))),
  ];
  const { text: out, row } = await rebuildOcrText(blocks);
  assert.equal(row, 40);
  assert.equal(out, [
    '深度学习模型的部署与优化实践',
    '技术分享.2026年12月阅读8分钟',
    P1 + P2 + P3,
    Q1 + Q2 + Q3,
    '常见的优化手段',
  ].join('\n\n'));
});

test('本地 OCR 版式重建：列表项各占一行，认不出的圆点按对齐关系补上', async () => {
  const item1 = line(text(160, 775, '量化:把浮点权重转换成低精度表示，显著减小模型体积并加速推理。'));
  const item2 = line(text(160, 841, '草枝:去掉不重要的连接或通道，降低计算量。'));
  // 第三项的圆点被认成了「。」：又小、居中、后面留空
  const item3 = line([word('。', 124, 917, 136, 929), ...text(160, 907, '图优化:合并算子、常量折叠，减少调度开销。')]);
  const blocks = [
    block(para(line(text(81, 689, '常见的优化手段'), 50))),
    // 前两项被 Tesseract 并成了一段
    block(para(item1, item2)),
    block(para(item3)),
    paragraph(1059, ['这些方法并不是互相排斥的，很多情况下组合使用才能达到最好的效果。', '当然，每种方法都会带来一定的精度损失。']),
  ];
  const { text: out } = await rebuildOcrText(blocks);
  const [list, body] = out.split('\n\n').slice(1);
  assert.equal(list, [
    '量化:把浮点权重转换成低精度表示，显著减小模型体积并加速推理。',
    '草枝:去掉不重要的连接或通道，降低计算量。',
    '• 图优化:合并算子、常量折叠，减少调度开销。',
  ].join('\n'));
  assert.equal(body, '这些方法并不是互相排斥的，很多情况下组合使用才能达到最好的效果。当然，每种方法都会带来一定的精度损失。');
});

test('本地 OCR 版式重建：英文按词距加空格，编号和正文连在一个词里也拆得开', async () => {
  const words = (y, list, startX = 80) => list.reduce((all, [t, w]) => {
    const x = all.length ? all[all.length - 1].bbox.x1 + 12 : startX;
    all.push(word(t, x, y, x + w, y + 31));
    return all;
  }, []);
  const blocks = [
    block(para(line(words(126, [['Most', 60], ['side', 48], ['projects', 100], ["don't", 70], ['fail', 44]])))),
    // 「1.Time-box」是一个词
    block(para(line(words(222, [['1.Time-box', 150], ['the', 42], ['first', 56], ['version.', 90], ['Two', 48], ['weekends', 110], ['is', 20], ['usually', 84], ['enough', 80]], 121)))),
    block(para(line(words(276, [['2.', 24], ['Write', 66], ['down', 60]], 119)))),
  ];
  const { text: out } = await rebuildOcrText(blocks);
  assert.equal(out, "Most side projects don't fail\n\n1. Time-box the first version. Two weekends is usually enough\n2. Write down");
});

test('本地 OCR 版式重建：双栏先左栏后右栏，通栏标题在最前', async () => {
  const blocks = [
    block(para(line(text(73, 87, '城市慢行系统建设调研报告'), 52))),
    paragraph(283, ['近年来，随着城市机动车保有量持续增长，道路资源日益紧张，步行和骑行环境的改善逐渐受到重视。调查显示，超过六成的受访者表示愿意在三公里以内', '的出行中选择步行或骑行。'], { left: 72, right: 1060 }),
    paragraph(459, ['目前主要问题集中在三个方面：非机动车道被占用、过街设施不足、以及夜间照明不够。这些问题在老城区尤为突出，由于道路空间有限', '改造难度和成本都相对较高。'], { left: 72, right: 1060 }),
    paragraph(283, ['首先应保证非机动车道的连续性，避免频繁中断。其次，在重点路口增设行人过街信号灯，缩短等待时间。最后，结合城市更新项目，逐步补充', '照明和无障碍设施。'], { left: 1141, right: 2128 }),
    paragraph(459, ['资金方面，建议设立专项资金，并鼓励社会资本参与。同时建立定期评估机制，根据实际使用情况动态调整方案，确保投入产生实效，让市民', '真正受益于慢行系统。'], { left: 1141, right: 2128 }),
  ];
  const { text: out } = await rebuildOcrText(blocks);
  const paras = out.split('\n\n');
  assert.equal(paras.length, 5);
  assert.equal(paras[0], '城市慢行系统建设调研报告');
  assert.ok(paras[1].startsWith('近年来') && paras[1].endsWith('的出行中选择步行或骑行。'), paras[1]);
  assert.ok(paras[2].startsWith('目前主要问题') && paras[2].endsWith('改造难度和成本都相对较高。'), paras[2]);
  assert.ok(paras[3].startsWith('首先应保证') && paras[3].endsWith('照明和无障碍设施。'), paras[3]);
  assert.ok(paras[4].startsWith('资金方面') && paras[4].endsWith('真正受益于慢行系统。'), paras[4]);
});

test('本地 OCR 版式重建：侧栏和正文被并成一行的，分栏后两侧重新识别；页眉不拆', async () => {
  const nav = (y, t) => line(text(48, y, t, { charWidth: 28 }));
  const main = (y, t) => line(text(571, y, t));
  const long = '很多团队的接口在上线之初响应很快，但随着业务迭代逐渐变慢，直到某天用户开始投诉才被重视。';
  const blocks = [
    // 页眉：品牌在左上角，链接靠右，横跨侧栏和正文之间的空白
    block(para(line([...text(64, 38, '开发者社区'), ...text(1946, 38, '首页文章课程问答', { charWidth: 30 })], 55))),
    block(para(nav(173, '推荐阅读'))),
    block(para(main(193, '为什么你的接口越来越慢'))),
    block(para(nav(245, '前端开发'), nav(319, '后端架构'))),
    // 并成一行：侧栏项 + 正文行
    block(para(line([...text(48, 375, '人工智能'), ...text(571, 375, long.slice(0, 30))]))),
    block(para(main(427, '地方的问题，而是很多个小问题叠加起来的结果。'))),
    block(para(line([...text(48, 507, '云计算'), ...text(571, 507, '最常见的原因是数据库查询。随着数据量增长，早期没加索引的字段都会被成倍放大')]))),
  ];
  const regions = [];
  const { text: out } = await rebuildOcrText(blocks, {
    recognizeRegion: async (rect) => {
      regions.push(rect);
      // 左边窄条是侧栏，右边是正文；重识别后各自行是行
      if (rect.width < 400) return [nav(173, '推荐阅读'), nav(245, '前端开发'), nav(319, '后端架构'), nav(390, '人工智能'), nav(465, '云计算'), nav(537, '职业发展')].map((l) => block(para(l)));
      return [block(para(main(193, '为什么你的接口越来越慢'))), block(para(main(375, long.slice(0, 30)), main(427, '地方的问题，而是很多个小问题叠加起来的结果。'))), block(para(main(507, '最常见的原因是数据库查询。随着数据量增长，早期没加索引的字段都会被成倍放大')))];
    },
  });
  assert.equal(regions.length, 2, '分栏后两侧都要重识别');
  assert.ok(regions[0].width < 400 && regions[1].left >= 570, JSON.stringify(regions));
  assert.equal(out, [
    '开发者社区首页文章课程问答',
    '推荐阅读',
    '前端开发',
    '后端架构',
    '人工智能',
    '云计算',
    '职业发展',
    '为什么你的接口越来越慢',
    long.slice(0, 30) + '地方的问题，而是很多个小问题叠加起来的结果。',
    '最常见的原因是数据库查询。随着数据量增长，早期没加索引的字段都会被成倍放大',
  ].join('\n\n'));
});

test('本地 OCR 版式重建：聊天截图左右气泡按从上到下读，不分成两栏', async () => {
  const left = (y, t) => line(text(64, y, t, { charWidth: 30 }));
  const right = (y, t) => line(text(800 - [...t].length * 30, y, t, { charWidth: 30 }));
  const bubbles = [
    left(141, '这个接口的限流是多少？刚才压测的时候返回了一堆'),
    right(253, '单账号每秒二十次请求，超出会被限流六十秒。'),
    left(365, '开了五十个并发，看来是超了。那有没有批量接口可以降低调用次数'),
    right(477, '有的，批量接口一次最多传一百条。'),
  ];
  const { text: out } = await rebuildOcrText(bubbles.map((l) => block(para(l))));
  assert.deepEqual(out.split('\n\n'), ['这个接口的限流是多少？刚才压测的时候返回了一堆', '单账号每秒二十次请求，超出会被限流六十秒。', '开了五十个并发，看来是超了。那有没有批量接口可以降低调用次数', '有的，批量接口一次最多传一百条。']);
});

test('本地 OCR 版式重建：对齐的多单元格是表格，按行输出', async () => {
  const cell = (x, y, t) => line(text(x, y, t, { charWidth: 30 }));
  const blocks = [
    block(para(line(text(81, 83, '三种部署方案对比'), 56))),
    block(para(cell(102, 203, '方案'), cell(462, 203, '延迟毫秒'), cell(1038, 203, '适用场景'))),
    block(para(cell(105, 291, '原始模型'), cell(462, 293, '四十二'), cell(1038, 291, '精度要求最高'))),
    block(para(cell(105, 379, '量化'), cell(464, 381, '二十三'), cell(1038, 379, '大多数在线服务'))),
    paragraph(575, ['从表中可以看出，蒸馏小模型在延迟和显存上都占有明显优势，但在复杂任务上的精度', '略有下降，需要根据业务容忍度选择。']),
  ];
  const { text: out } = await rebuildOcrText(blocks);
  assert.equal(out, [
    '三种部署方案对比',
    '方案 | 延迟毫秒 | 适用场景\n原始模型 | 四十二 | 精度要求最高\n量化 | 二十三 | 大多数在线服务',
    '从表中可以看出，蒸馏小模型在延迟和显存上都占有明显优势，但在复杂任务上的精度略有下降，需要根据业务容忍度选择。',
  ].join('\n\n'));
});

test('本地 OCR 版式重建：同一视觉行被拆成两段时接回去，重复的片段丢掉', async () => {
  const blocks = [
    block(para(line(text(80, 574, '从表中可以看出，蒸馏小模型在延迟和显存上都占有明显优势，但在复杂任务上的精度略有下', { charWidth: 32 })))),
    // 第二个视觉行被按表格的列切成了两段
    block(para(line(text(80, 632, '降，需要')))),
    block(para(line(text(208, 632, '根据业务容忍度选择。')))),
    block(para(line(text(80, 700, '第二段。')))),
    // 下一行内容已经包含在上一行里（Tesseract 把两行框成了一个）
    block(para(line(text(80, 700, '第二段。')))),
  ];
  const { text: out } = await rebuildOcrText(blocks);
  assert.equal(out, '从表中可以看出，蒸馏小模型在延迟和显存上都占有明显优势，但在复杂任务上的精度略有下降，需要根据业务容忍度选择。\n\n第二段。');
});

test('本地 OCR 行信息：汉字之间不加空格、词距够才加，置信度低的词不计', () => {
  const latin = line([word('Py', 80, 160, 110, 184, 20), word('thon', 122, 160, 190, 184)]);
  const lines = ocrLines([block(para(line(text(80, 100, '深度学习')), latin))]);
  assert.equal(lines.map((l) => l.text).join('|'), '深度学习|Py thon');
  assert.deepEqual(ocrStats(lines), { chars: 8, conf: 95 });
  // 词框高度 30（1.25 × 30）比行高估计 40 小，以小的为准
  assert.equal(ocrTextSize(lines), 37.5);
});

test('本地 OCR 放大倍数：字小于 19 像素左右才放大，像素数封顶', () => {
  assert.equal(ocrUpscale({ row: 24, width: 800, height: 600 }), 1);
  assert.equal(ocrUpscale({ row: 20, width: 800, height: 600 }), 2);
  assert.equal(ocrUpscale({ row: 10, width: 800, height: 600 }), 3);
  // 整屏截图放大 3 倍会超过 1200 万像素，退到 2 倍；再放大也超就不放大
  assert.equal(ocrUpscale({ row: 10, width: 1920, height: 1080 }), 2);
  assert.equal(ocrUpscale({ row: 20, width: 3000, height: 2000 }), 1);
});

test('本地 OCR 识别流程：彩色底多的图多跑一遍灰度取字多的；小字用灰度图放大再识别；重识别沿用选中的那遍', async () => {
  /** count 行、每行一个字（高度 glyph）的结果 */
  const fake = (count, glyph) => [block(...Array.from({ length: count }, (_, i) => para(line([word('字', 80, 100 + i * glyph * 2, 80 + glyph, 100 + i * glyph * 2 + glyph)], glyph * 1.3))))];
  const calls = [];
  const recognize = async ({ variant, factor, rectangle }) => {
    calls.push(`${variant}${factor}x${rectangle ? '(region)' : ''}`);
    if (rectangle) return fake(5, 60);
    if (variant === 'color' && factor === 1) return fake(10, 15);
    if (variant === 'gray' && factor === 1) return fake(20, 15);
    return fake(30, 30);
  };
  const size = { width: 800, height: 600 };
  // 普通文档（字不小）：只识别一遍彩色
  calls.length = 0;
  await recognizeLayout({ size, colorful: false, recognize: async () => { calls.push('color1x'); return fake(10, 30); } });
  assert.deepEqual(calls, ['color1x']);
  // 彩色底多：灰度认出的字更多，后面都沿用灰度；字小再用灰度图放大识别一遍
  calls.length = 0;
  const { text } = await recognizeLayout({ size, colorful: true, recognize });
  assert.deepEqual(calls, ['color1x', 'gray1x', 'gray2x']);
  assert.equal(text.split('\n\n').length, 30);
  // 字小但灰度放大后认出的字明显变少（表格被当成图片）：退回原尺寸的那遍
  calls.length = 0;
  const few = async ({ variant, factor }) => {
    calls.push(`${variant}${factor}x`);
    return factor === 1 ? fake(20, 12) : fake(10, 24);
  };
  const fallback = await recognizeLayout({ size, colorful: false, recognize: few });
  assert.deepEqual(calls, ['color1x', 'gray2x']);
  assert.equal(fallback.text.split('\n\n').length, 20);
});
