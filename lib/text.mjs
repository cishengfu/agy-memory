/**
 * 文本工具：安全截断（不腰斩 Emoji 代理对）、检索词元化、主题名 slug 规范化。
 * 注意：本模块不得依赖其它 lib 模块，避免循环引用。
 */

/**
 * 按 UTF-16 长度（即 String.length）上限截断，但绝不切断代理对。
 * @param {string} str
 * @param {number} maxUnits
 * @returns {string}
 */
export function sliceUnits(str, maxUnits) {
  const text = String(str ?? '');
  if (maxUnits <= 0) return '';
  if (text.length <= maxUnits) return text;
  let out = '';
  for (const ch of text) {
    if (out.length + ch.length > maxUnits) break;
    out += ch;
  }
  return out;
}

/**
 * 折叠空白后安全截断单行文本，超长时以 ... 结尾。
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
export function clipSafe(text, maxLen) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (!clean || maxLen <= 0) return '';
  if (clean.length <= maxLen) return clean;
  if (maxLen <= 3) return sliceUnits(clean, maxLen);
  return `${sliceUnits(clean, maxLen - 3).trimEnd()}...`;
}

/**
 * 多行预算截断：尽量在换行处截断，超长时追加「已截断」标记，且不切断代理对。
 * @param {string} text
 * @param {number} maxLen
 * @returns {string}
 */
export function clipBlockSafe(text, maxLen) {
  const raw = String(text ?? '');
  if (!raw || maxLen <= 0) return '';
  if (raw.length <= maxLen) return raw;
  if (maxLen <= 20) return sliceUnits(raw, maxLen);

  const suffix = '\n...（已截断）';
  const head = sliceUnits(raw, maxLen - suffix.length);
  const lastNewline = head.lastIndexOf('\n');
  const cut = lastNewline > maxLen * 0.4 ? head.slice(0, lastNewline) : head;
  return `${cut.trimEnd()}${suffix}`;
}

export const QUERY_STOP_BIGRAMS = new Set([
  '什么',
  '多少',
  '请问',
  '怎么',
  '如何',
  '一下',
  '帮我',
  '帮助',
  '可以',
  '是否',
  '有没有',
  '这个',
  '那个',
  '为什么',
  '哪里',
  '哪些',
  '应该',
  '需要',
  '关于',
]);

export const QUERY_STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'how',
  'what',
  'why',
  'with',
  'from',
  'that',
  'this',
  'about',
  'please',
  'can',
  'could',
  'should',
]);

/**
 * 向词元集合中加入技术符号（C++/C# 等）、英文/数字词（含复合子词）与中文 2-gram。
 * @param {Set<string>} set
 * @param {string} lower 已转小写的文本
 */
function addWordTokens(set, lower) {
  // 单次消费完整字母数字段（含无后缀词），避免长串回溯退化。
  for (const m of lower.matchAll(/[a-z][a-z0-9]*(\+\+|#)?/g)) {
    if (m[1]) set.add(m[0]);
  }
  for (const m of lower.matchAll(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g)) {
    const word = m[0];
    if (word.length >= 2) set.add(word);
    if (/[._-]/.test(word)) {
      for (const sub of word.split(/[._-]+/)) {
        if (sub.length >= 2) set.add(sub);
      }
    }
  }
  for (const m of lower.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (seg.length === 1) {
      set.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        set.add(seg.slice(i, i + 2));
      }
    }
  }
}

/**
 * 抽取检索与相似度共享的词元集合（英文词 + 中文 2-gram + 标签）。
 * @param {string} text
 * @param {string[]} [tags]
 * @returns {Set<string>}
 */
export function tokenizeText(text, tags = []) {
  const tokens = new Set();
  addWordTokens(tokens, String(text ?? '').toLowerCase());
  if (Array.isArray(tags)) {
    for (const tag of tags) {
      const clean = String(tag ?? '').trim().toLowerCase();
      if (!clean) continue;
      tokens.add(`#${clean}`);
      addWordTokens(tokens, clean);
    }
  }
  return tokens;
}

/**
 * 解析查询字符串为小写空格词项与词元集合（复用中文无空格 2-gram）。
 * @param {string} query
 * @returns {{ terms: string[], tokens: Set<string> }}
 */
export function parseSearchQuery(query) {
  const clean = String(query ?? '').trim();
  if (!clean) return { terms: [], tokens: new Set() };
  return {
    terms: clean.toLowerCase().split(/\s+/).filter(Boolean),
    tokens: tokenizeText(clean),
  };
}

/**
 * 基于语料词元集合构建轻量平滑 IDF 权重表（N <= 1 时返回空 Map）。
 * 高频泛词权重接近 1，稀有专词权重显著更高，绝不压零。
 * @param {Array<Set<string>>} docTokenSets
 * @returns {Map<string, number>}
 */
export function buildIdfWeights(docTokenSets) {
  const weights = new Map();
  if (!Array.isArray(docTokenSets) || docTokenSets.length <= 1) {
    return weights;
  }
  const totalDocs = docTokenSets.length;
  const docFreq = new Map();
  for (const tokenSet of docTokenSets) {
    if (!tokenSet || typeof tokenSet[Symbol.iterator] !== 'function') continue;
    for (const tok of tokenSet) {
      docFreq.set(tok, (docFreq.get(tok) || 0) + 1);
    }
  }
  for (const [tok, df] of docFreq.entries()) {
    weights.set(tok, Math.log((totalDocs + 1) / (df + 1)) + 1);
  }
  return weights;
}

function getTermWeight(term, idfWeights) {
  if (!idfWeights || idfWeights.size === 0) return 1;
  if (idfWeights.has(term)) return idfWeights.get(term);
  const subTokens = tokenizeText(term);
  let sum = 0;
  let count = 0;
  for (const tok of subTokens) {
    if (idfWeights.has(tok)) {
      sum += idfWeights.get(tok);
      count += 1;
    }
  }
  return count > 0 ? sum / count : 1;
}

/**
 * 综合子串命中与中文 2-gram / 词元重叠计算查询匹配得分；无匹配返回 0。
 * 可选传入 idfWeights 对排序加权（不收窄召回门槛）。
 * @param {string} text
 * @param {string[]} terms
 * @param {Set<string>} queryTokens
 * @param {string[]} [tags]
 * @param {Map<string, number>|null} [idfWeights]
 * @returns {number}
 */
export function scoreQueryMatch(text, terms, queryTokens, tags = [], idfWeights = null) {
  if (!terms.length && queryTokens.size === 0) return 1;
  const lower = String(text || '').toLowerCase();
  const hasIdf = idfWeights instanceof Map && idfWeights.size > 0;

  let substringHits = 0;
  let substringScore = 0;
  for (const term of terms) {
    if (lower.includes(term)) {
      substringHits += 1;
      substringScore += hasIdf ? getTermWeight(term, idfWeights) * 3 : 3;
    }
  }

  let matchedTokenCount = 0;
  let weightedTokenOverlap = 0;
  if (queryTokens.size > 0) {
    const docTokens = tokenizeText(lower, tags);
    for (const qt of queryTokens) {
      if (docTokens.has(qt)) {
        matchedTokenCount += 1;
        weightedTokenOverlap += hasIdf ? (idfWeights.get(qt) ?? 1) : 1;
      }
    }
  }

  if (substringHits > 0) {
    return substringScore + weightedTokenOverlap;
  }

  // 对无空格中文/中英混合查询（如「打包空格」「Windows打包」），使用词元重叠兜底
  const minOverlap = queryTokens.size <= 2 ? queryTokens.size : Math.max(2, Math.ceil(queryTokens.size * 0.4));
  if (queryTokens.size > 0 && matchedTokenCount >= minOverlap) {
    return weightedTokenOverlap;
  }
  return 0;
}

const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?=\.|$)/i;

/**
 * 主题名 → 唯一规范 slug（文件名、链接解析、召回、体检共用）。
 * 保留中日韩字符；统一 NFC 与小写；替换 Windows 非法字符；避开保留设备名；限长 60。
 * @param {string} name
 * @returns {string}
 */
export function slugifyTopicName(name) {
  let s = String(name ?? '').normalize('NFC').trim().toLowerCase();
  s = s
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[.\-]+|[.\-]+$/g, '');
  s = Array.from(s).slice(0, 60).join('').replace(/[.\-]+$/g, '');
  s = s.replace(WINDOWS_RESERVED_RE, prefix => `${prefix}-topic`);
  if (!s) {
    throw new Error('主题名无效，无法生成合法文件名');
  }
  return s;
}

/**
 * slugifyTopicName 的容错版本：无效时返回空字符串。
 * @param {string} name
 * @returns {string}
 */
export function trySlugifyTopicName(name) {
  try {
    return slugifyTopicName(name);
  } catch {
    return '';
  }
}