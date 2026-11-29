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

/**
 * 向词元集合中加入英文/数字词与中文 2-gram。
 * @param {Set<string>} set
 * @param {string} lower 已转小写的文本
 */
function addWordTokens(set, lower) {
  for (const m of lower.matchAll(/[a-z0-9]+(?:[._-][a-z0-9]+)*/g)) {
    if (m[0].length >= 2) set.add(m[0]);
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
 * 综合子串命中与中文 2-gram / 词元重叠计算查询匹配得分；无匹配返回 0。
 * @param {string} text
 * @param {string[]} terms
 * @param {Set<string>} queryTokens
 * @param {string[]} [tags]
 * @returns {number}
 */
export function scoreQueryMatch(text, terms, queryTokens, tags = []) {
  if (!terms.length && queryTokens.size === 0) return 1;
  const lower = String(text || '').toLowerCase();

  let substringHits = 0;
  for (const term of terms) {
    if (lower.includes(term)) substringHits += 1;
  }

  let tokenOverlap = 0;
  if (queryTokens.size > 0) {
    const docTokens = tokenizeText(lower, tags);
    for (const qt of queryTokens) {
      if (docTokens.has(qt)) tokenOverlap += 1;
    }
  }

  if (substringHits > 0) {
    return substringHits * 3 + tokenOverlap;
  }

  // 对无空格中文/中英混合查询（如「打包空格」「Windows打包」），使用词元重叠兜底
  const minOverlap = queryTokens.size <= 2 ? queryTokens.size : Math.max(2, Math.ceil(queryTokens.size * 0.4));
  if (queryTokens.size > 0 && tokenOverlap >= minOverlap) {
    return tokenOverlap;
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