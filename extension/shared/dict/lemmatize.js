/**
 * 英文词形还原（规则 + 常见不规则词）。只在词典查不到原词时用来重查一次，
 * 所以宁可保守：规则只覆盖最常见的屈折变化。
 */

const IRREGULAR = new Map(Object.entries({
  // 复数
  men: 'man', women: 'woman', children: 'child', people: 'person', feet: 'foot', teeth: 'tooth',
  mice: 'mouse', geese: 'goose', oxen: 'ox', criteria: 'criterion', phenomena: 'phenomenon',
  analyses: 'analysis', diagnoses: 'diagnosis', bases: 'basis', crises: 'crisis', theses: 'thesis',
  hypotheses: 'hypothesis', indices: 'index', matrices: 'matrix', vertices: 'vertex', cacti: 'cactus',
  fungi: 'fungus', nuclei: 'nucleus', alumni: 'alumnus', stimuli: 'stimulus', syllabi: 'syllabus', radii: 'radius',
  // 过去式 / 过去分词
  ran: 'run', went: 'go', gone: 'go', got: 'get', gotten: 'get', made: 'make', took: 'take', taken: 'take',
  came: 'come', saw: 'see', seen: 'see', knew: 'know', known: 'know', grew: 'grow', grown: 'grow',
  threw: 'throw', thrown: 'throw', drew: 'draw', drawn: 'draw', flew: 'fly', flown: 'fly', blew: 'blow',
  blown: 'blow', drove: 'drive', driven: 'drive', rode: 'ride', ridden: 'ride', rose: 'rise', risen: 'rise',
  ate: 'eat', eaten: 'eat', fell: 'fall', fallen: 'fall', stole: 'steal', stolen: 'steal', gave: 'give',
  given: 'give', wrote: 'write', written: 'write', spoke: 'speak', spoken: 'speak', broke: 'break',
  broken: 'break', chose: 'choose', chosen: 'choose', woke: 'wake', woken: 'wake', forgot: 'forget',
  forgotten: 'forget', began: 'begin', begun: 'begin', sang: 'sing', sung: 'sing', sank: 'sink', sunk: 'sink',
  swam: 'swim', swum: 'swim', drank: 'drink', drunk: 'drink', rang: 'ring', rung: 'ring', wore: 'wear',
  worn: 'wear', tore: 'tear', torn: 'tear', swore: 'swear', sworn: 'swear', hid: 'hide', hidden: 'hide',
  bit: 'bite', bitten: 'bite', became: 'become', was: 'be', were: 'be', been: 'be', am: 'be', is: 'be',
  are: 'be', had: 'have', does: 'do', did: 'do', done: 'do', bought: 'buy', brought: 'bring',
  thought: 'think', taught: 'teach', caught: 'catch', fought: 'fight', found: 'find', left: 'leave',
  felt: 'feel', kept: 'keep', slept: 'sleep', swept: 'sweep', told: 'tell', sold: 'sell', sent: 'send',
  spent: 'spend', built: 'build', lent: 'lend', meant: 'mean', heard: 'hear', held: 'hold', said: 'say',
  paid: 'pay', met: 'meet', led: 'lead', fed: 'feed', shot: 'shoot', lost: 'lose', won: 'win', sat: 'sit',
  stood: 'stand', understood: 'understand', laid: 'lay', sought: 'seek', dealt: 'deal', hung: 'hang',
  wound: 'wind', lit: 'light', fled: 'flee', forbade: 'forbid', forbidden: 'forbid',
  // 比较级 / 最高级
  better: 'good', worse: 'bad', best: 'good', worst: 'bad', more: 'many', most: 'many', less: 'little',
  least: 'little', fewer: 'few', fewest: 'few',
}));

/**
 * 返回可能的词原形候选（按可能性排序，最多 5 个）。
 * @param {string} word
 * @returns {string[]}
 */
export function lemmatize(word) {
  const w = String(word ?? '').toLowerCase().trim();
  if (!w) return [];
  const out = [];
  const push = (candidate) => {
    if (candidate && candidate.length >= 2 && candidate !== w && !out.includes(candidate)) out.push(candidate);
  };

  const irregular = IRREGULAR.get(w);
  if (irregular) push(irregular);

  // 以辅音 + y 结尾的词：-ies / -ied → y
  if (/[^aeiou]ies$/.test(w) && w.length > 4) push(w.slice(0, -3) + 'y');
  if (/[^aeiou]ied$/.test(w) && w.length > 4) push(w.slice(0, -3) + 'y');

  if (w.endsWith('ing') && w.length > 5) {
    const stem = w.slice(0, -3);
    push(stem);
    push(stem + 'e');
    if (/(.)\1$/.test(stem)) push(stem.slice(0, -1));
  }
  if (w.endsWith('ed') && w.length > 4) {
    const stem = w.slice(0, -2);
    push(stem);
    push(stem + 'e');
    if (/(.)\1$/.test(stem)) push(stem.slice(0, -1));
  }
  if (/(.)\1er$/.test(w) && w.length > 4) push(w.slice(0, -3));
  if (/(.)\1est$/.test(w) && w.length > 5) push(w.slice(0, -4));
  if (/[^aeiou]ier$/.test(w) && w.length > 4) push(w.slice(0, -3) + 'y');
  if (/[^aeiou]iest$/.test(w) && w.length > 5) push(w.slice(0, -4) + 'y');

  if (/(s|x|z|ch|sh)es$/.test(w) && w.length > 4) push(w.slice(0, -2));
  if (/[^aeiou]oes$/.test(w) && w.length > 4) push(w.slice(0, -2));
  if (w.endsWith('s') && !/(ss|us|is)$/.test(w) && w.length > 3) push(w.slice(0, -1));

  return out.slice(0, 5);
}
