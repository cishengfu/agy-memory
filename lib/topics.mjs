import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { redactFields, redactText } from './redact.mjs';
import { checkedPath, ordinaryFile } from './fs-safe.mjs';
import {
  atomicWriteFile,
  ensureStore,
  getActiveMemories,
  getDataDir,
  withFileLock,
} from './store.mjs';
import { slugifyTopicName, trySlugifyTopicName } from './text.mjs';
import { formatShortDate } from './workspace.mjs';

/**
 * 解析极简 YAML Frontmatter（零依赖），容错畸形块并标出 parseError。
 * @param {string} raw
 * @param {string} fallbackTitle
 * @returns {{ meta: { title: string, aliases: string[], workspaces: string[], pin: boolean, updated: string }, body: string, parseError: boolean }}
 */
export function parseTopicMarkdown(raw, fallbackTitle = '') {
  const text = String(raw ?? '').replace(/^\uFEFF/, '');
  const meta = {
    title: fallbackTitle,
    aliases: [],
    workspaces: [],
    pin: false,
    updated: '',
  };

  if (!text.startsWith('---')) {
    return { meta, body: text.trim(), parseError: false };
  }

  const endMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!endMatch) {
    // 以 --- 开头但缺少闭合分隔符
    const firstNl = text.indexOf('\n');
    const body = firstNl >= 0 ? text.slice(firstNl + 1).trim() : '';
    return { meta, body, parseError: true };
  }

  const fmBlock = endMatch[1];
  const body = text.slice(endMatch[0].length).trim();
  let parseError = false;
  let activeArrayKey = '';

  const parseInlineArray = (val) => {
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    return inner
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
  };

  for (const rawLine of fmBlock.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('- ') && activeArrayKey) {
      const item = line.slice(2).trim().replace(/^['"]|['"]$/g, '');
      if (item) meta[activeArrayKey].push(item);
      continue;
    }

    const kv = line.match(/^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/);
    if (!kv) {
      parseError = true;
      activeArrayKey = '';
      continue;
    }

    const key = kv[1].toLowerCase();
    const val = kv[2].trim();
    activeArrayKey = '';

    if (key === 'title') {
      meta.title = val.replace(/^['"]|['"]$/g, '') || fallbackTitle;
    } else if (key === 'updated') {
      meta.updated = val.replace(/^['"]|['"]$/g, '');
    } else if (key === 'pin') {
      meta.pin = /^(true|yes|1)$/i.test(val);
    } else if (key === 'aliases' || key === 'workspaces') {
      if (!val) {
        activeArrayKey = key;
      } else if (val.startsWith('[') && val.endsWith(']')) {
        meta[key] = parseInlineArray(val);
      } else {
        meta[key] = val
          .split(',')
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
          .filter(Boolean);
      }
    }
  }

  return { meta, body, parseError };
}

/**
 * 序列化主题页 Frontmatter 与正文。
 * @param {{ title: string, aliases?: string[], workspaces?: string[], pin?: boolean, updated?: string }} meta
 * @param {string} body
 * @returns {string}
 */
export function serializeTopicMarkdown(meta, body) {
  const esc = (s) => String(s || '').replace(/\r?\n/g, ' ').trim();
  const fmtArr = (arr) => `[${(arr || []).map((x) => esc(x)).filter(Boolean).join(', ')}]`;
  const lines = [
    '---',
    `title: ${esc(meta.title)}`,
    `aliases: ${fmtArr(meta.aliases)}`,
    `workspaces: ${fmtArr(meta.workspaces)}`,
    `pin: ${Boolean(meta.pin)}`,
    `updated: ${esc(meta.updated || formatShortDate(new Date()))}`,
    '---',
    '',
    String(body || '').trim(),
  ];
  return lines.join('\n').trimEnd() + '\n';
}

// 在原始 Markdown 上追加，保留用户手写 Frontmatter 字段、注释与既有正文格式。
function appendTopicMarkdown(existing, meta, content) {
  const raw = existing.raw;
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const fm = /^(\uFEFF?---\r?\n)([\s\S]*?)(^---(?:\r?\n|$))/m.exec(raw);
  let original;
  if (!fm || fm.index !== 0) {
    // 无完整 Frontmatter 的纯 Markdown（含残缺分隔块）在首次补头时完整保留原正文。
    const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
    original = bom + serializeTopicMarkdown(meta, '').replace(/\n/g, eol) +
      eol + raw.slice(bom.length);
  } else {
    let header = fm[2];
    function update(key, value, additions = null) {
      const field = new RegExp('^(' + key + '[ \\t]*:[ \\t]*)([^\\r\\n]*)(\\r?\\n|$)', 'im');
      const match = field.exec(header);
      if (!match) {
        header += key + ': ' + value + eol;
        return;
      }
      const [, prefix, tail, newline] = match;
      // 行内数组值内部的 #（如 "build #2"）属于值本身，不应视作行尾注释。
      const close = tail.startsWith('[') ? tail.lastIndexOf(']') : -1;
      const searchFrom = close + 1;
      const hashAt = tail.slice(searchFrom).search(/(?:^|[ \t])#/);
      const commentAt = hashAt < 0 ? -1 : searchFrom + hashAt;
      const comment = commentAt < 0 ? '' : tail.slice(commentAt);
      const current = (commentAt < 0 ? tail : tail.slice(0, commentAt)).trimEnd();
      let next = prefix + value + (comment.startsWith('#') ? ' ' : '') + comment + newline;
      if (additions) {
        if (!current) {
          // 块级列表后可能穿插注释或已有项，按原有缩进追加在列表块末尾。
          const rest = header.slice(match.index + match[0].length);
          const indent = /^(?:[ \t]*(?:#[^\r\n]*)?\r?\n)*([ \t]*)- /i.exec(rest)?.[1] ?? '  ';
          const block = /^(?:(?:[ \t]*-[ \t]+[^\r\n]*|[ \t]*(?:#[^\r\n]*)?)\r?\n)*/.exec(rest)[0];
          const pos = match.index + match[0].length + block.length;
          header = header.slice(0, pos) + additions.map(item => indent + '- ' + item + eol).join('') + header.slice(pos);
          return;
        }
        // 保留原有行内写法、引号与行尾注释。
        let list;
        if (current.startsWith('[') && current.endsWith(']')) {
          const beforeClose = current.slice(0, -1);
          const separator = beforeClose.slice(1).trim() ? ', ' : '';
          list = beforeClose + separator + additions.join(', ') + ']';
        } else {
          list = current + ', ' + additions.join(', ');
        }
        next = prefix + list + comment + newline;
      }
      header = header.slice(0, match.index) + next + header.slice(match.index + match[0].length);
    }
    for (const key of ['aliases', 'workspaces']) {
      const additions = meta[key].filter(item => !existing[key].includes(item))
        .map(item => String(item).replace(/\r?\n/g, ' ').trim());
      if (additions.length) update(key, '[' + additions.join(', ') + ']', additions);
    }
    if (existing.pin !== meta.pin) update('pin', String(meta.pin));
    if (existing.updated !== meta.updated) update('updated', meta.updated);
    original = fm[1] + header + fm[3] + raw.slice(fm[0].length);
  }
  const separator = original.endsWith(eol + eol) ? '' : original.endsWith('\n') ? eol : eol + eol;
  return original + separator + content + eol;
}

/**
 * 提取 Markdown 中的 [[双链]]（支持 [[名]]、[[名|显示名]]、[[名#小节]]，忽略代码块内内容）。
 * @param {string} markdown
 * @returns {Array<{ raw: string, slug: string }>}
 */
export function extractWikiLinks(markdown) {
  if (!markdown) return [];
  const cleaned = redactText(markdown)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`[^`\r\n]*`/g, ' ');

  const seen = new Set();
  const links = [];
  for (const m of cleaned.matchAll(/\[\[([^\]\r\n]+)\]\]/g)) {
    const inner = m[1].trim();
    if (inner.includes('[已隐藏')) continue;
    const targetName = inner.split('|')[0].split('#')[0].trim();
    if (!targetName) continue;
    const slug = trySlugifyTopicName(targetName);
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    links.push({ raw: targetName, slug });
  }
  return links;
}

// 标题进入 slug 后会被小写、截断，旧页上的凭据必须在这之前识别。
function topicIndexSlug(name) {
  const raw = String(name ?? '');
  const slug = trySlugifyTopicName(raw);
  if (!slug || raw === redactText(raw)) return slug;
  return 'topic-private-' + createHash('sha256').update(slug).digest('hex').slice(0, 40);
}

/**
 * 扫描 ~/.agy-memory/topics/*.md，计算正反向双链与别名冲突（目录不存在时安全返回空集）。
 * @param {string} [dataDir]
 */
export function listTopics(dataDir = getDataDir()) {
  const topicsDir = checkedPath(dataDir, 'topics');
  if (!fs.existsSync(topicsDir)) {
    return {
      topics: [],
      bySlug: new Map(),
      aliasMap: new Map(),
      aliasConflicts: [],
    };
  }

  const files = fs
    .readdirSync(topicsDir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isFile() &&
        d.name.toLowerCase().endsWith('.md') &&
        !d.name.toLowerCase().endsWith('.bak')
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  const topics = [];
  const bySlug = new Map();
  const aliasMap = new Map();
  const aliasConflicts = [];

  for (const entry of files) {
    const baseName = entry.name.slice(0, -3);
    const filePath = ordinaryFile(checkedPath(topicsDir, entry.name));
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = parseTopicMarkdown(raw, baseName);
    const title = parsed.meta.title || baseName;
    const diskSlug = trySlugifyTopicName(baseName);
    // 历史文件名可能已经是原始敏感标题或别名的 slug。
    const sourceName = [title, ...parsed.meta.aliases].find(name =>
      name !== redactText(name) && diskSlug && trySlugifyTopicName(name) === diskSlug);
    const fileSlug = topicIndexSlug(sourceName || baseName) || baseName.toLowerCase();
    const titleSlug = topicIndexSlug(title) || fileSlug;
    const aliasSlugs = parsed.meta.aliases.map(topicIndexSlug).filter(Boolean);
    const selfSlugs = new Set([fileSlug, titleSlug, ...aliasSlugs]);

    const rawOutLinks = extractWikiLinks(parsed.body).filter((l) => !selfSlugs.has(l.slug));

    const topic = {
      slug: fileSlug,
      titleSlug,
      title,
      aliases: parsed.meta.aliases,
      aliasSlugs,
      workspaces: parsed.meta.workspaces,
      pin: parsed.meta.pin,
      updated: parsed.meta.updated,
      body: parsed.body,
      raw,
      parseError: parsed.parseError,
      filePath,
      outLinks: rawOutLinks,
      inLinks: [],
    };

    topics.push(topic);
    bySlug.set(fileSlug, topic);
    // 老客户端可能保存过原磁盘 slug；仅作为内部查找键，返回值始终用公开 ID。
    if (diskSlug && diskSlug !== fileSlug) bySlug.set(diskSlug, topic);

    for (const keySlug of selfSlugs) {
      const existing = aliasMap.get(keySlug);
      if (existing && existing.filePath !== topic.filePath) {
        aliasConflicts.push({
          slug: keySlug,
          topics: [existing.slug, topic.slug],
        });
      } else if (!existing) {
        aliasMap.set(keySlug, topic);
      }
    }
  }

  // 计算反向入链
  for (const src of topics) {
    for (const link of src.outLinks) {
      const target = bySlug.get(link.slug) || aliasMap.get(link.slug);
      if (target && target.slug !== src.slug && !target.inLinks.includes(src.slug)) {
        target.inLinks.push(src.slug);
      }
    }
  }

  return { topics, bySlug, aliasMap, aliasConflicts };
}

/**
 * 读取单个主题页详情、正反向双链与 tags 关联记忆。
 * @param {string} dataDir
 * @param {string} name
 */
export function readTopic(dataDir = getDataDir(), name) {
  const targetSlug = topicIndexSlug(name);
  if (!targetSlug) {
    return { found: false, reason: '主题名不能为空' };
  }

  const index = listTopics(dataDir);
  const topic = index.bySlug.get(targetSlug) || index.aliasMap.get(targetSlug);
  if (!topic) {
    return { found: false, slug: targetSlug };
  }

  const selfSlugs = new Set([topic.slug, topic.titleSlug, ...topic.aliasSlugs]);
  const resolvedOutLinks = topic.outLinks.map((l) => {
    const target = index.bySlug.get(l.slug) || index.aliasMap.get(l.slug);
    return {
      raw: l.raw,
      slug: l.slug,
      exists: Boolean(target),
      title: target?.title || l.raw,
    };
  });

  const inLinkTopics = topic.inLinks
    .map((s) => index.bySlug.get(s))
    .filter(Boolean)
    .map((t) => ({ slug: t.slug, title: t.title }));

  const activeMems = getActiveMemories(dataDir);
  const relatedMemories = activeMems
    .filter((m) =>
      Array.isArray(m.tags) &&
      m.tags.some((tag) => {
        const ts = trySlugifyTopicName(tag);
        return ts && selfSlugs.has(ts);
      })
    )
    .slice(0, 8);

  return {
    found: true,
    topic,
    resolvedOutLinks,
    inLinks: inLinkTopics,
    relatedMemories,
  };
}

/**
 * 新建、覆盖更新或追加写入跨区主题页（加锁并发安全，replace 前自动留 .bak）。
 * @param {string} dataDir
 * @param {{ name: string, content: string, mode?: 'replace'|'append', aliases?: string[], workspaces?: string[], pin?: boolean }} input
 */
export function writeTopic(dataDir = getDataDir(), input = {}) {
  return writeTopicChecked(dataDir, input, false);
}

// 仅“预览为新建”的导入要求目标仍然不存在；在已有写锁内核实。
export function writeTopicChecked(dataDir, input, requireNew, lock = withFileLock) {
  if (JSON.stringify(input) !== JSON.stringify(redactFields(input))) {
    throw new Error('主题内容含可识别的凭据，请移除后重试');
  }
  const rawName = String(input?.name || '').trim();
  const slug = slugifyTopicName(rawName);
  const content = String(input?.content || '').trim();
  if (!content) {
    throw new Error('主题页内容 content 不能为空');
  }
  if (input.mode !== undefined && !['replace', 'append'].includes(input.mode)) {
    throw new Error('无效的主题写入模式');
  }
  const mode = input?.mode === 'append' ? 'append' : 'replace';

  const cleanList = (arr) =>
    Array.isArray(arr)
      ? Array.from(new Set(arr.map((x) => String(x || '').trim()).filter(Boolean)))
      : typeof arr === 'string'
        ? Array.from(new Set(arr.split(/[,，]+/).map((x) => x.trim()).filter(Boolean)))
        : [];

  const inAliases = cleanList(input?.aliases);
  const inWorkspaces = cleanList(input?.workspaces);

  ensureStore(dataDir);

  return lock(dataDir, (beforeWrite) => {
    const topicsDir = checkedPath(dataDir, 'topics');
    fs.mkdirSync(topicsDir, { recursive: true });

    const index = listTopics(dataDir);
    if (index.aliasConflicts.some(c => c.slug === slug)) {
      throw new Error('该名称匹配多个主题，请先使用唯一名称');
    }
    const existing = index.bySlug.get(slug) || index.aliasMap.get(slug);
    if (requireNew && existing) {
      throw new Error('预览后出现了同名主题，请重新预览后确认');
    }
    const filePath = existing ? existing.filePath : ordinaryFile(checkedPath(topicsDir, `${slug}.md`));

    const mergedAliases = existing
      ? Array.from(new Set([...existing.aliases, ...inAliases]))
      : inAliases;
    const mergedWorkspaces = existing
      ? Array.from(new Set([...existing.workspaces, ...inWorkspaces]))
      : inWorkspaces;
    const pin = typeof input?.pin === 'boolean' ? input.pin : Boolean(existing?.pin);
    const title = existing ? existing.title : rawName;
    const updated = formatShortDate(new Date());

    const meta = { title, aliases: mergedAliases, workspaces: mergedWorkspaces, pin, updated };
    const appending = existing && mode === 'append';
    const existed = fs.existsSync(filePath);
    beforeWrite?.(filePath);
    if (existing && mode === 'replace' && existed) {
      atomicWriteFile(ordinaryFile(`${filePath}.bak`), fs.readFileSync(filePath));
    }
    const serialized = appending
      ? appendTopicMarkdown(existing, meta, content)
      : serializeTopicMarkdown(meta, content);
    const nextBody = appending ? parseTopicMarkdown(serialized, title).body : content;
    atomicWriteFile(filePath, serialized);

    const finalSlug = existing ? existing.slug : slug;
    const outLinks = extractWikiLinks(nextBody).filter((l) => l.slug !== finalSlug);

    return {
      ok: true,
      action: existed ? 'updated' : 'added',
      mode,
      slug: finalSlug,
      title,
      filePath,
      outLinks,
    };
  });
}
