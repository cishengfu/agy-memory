import { randomBytes } from 'node:crypto';
import { maskCredentials, redactFields, redactText } from './redact.mjs';
import {
  addMemory,
  computeMemoryContentHash,
  ensureStore,
  getActiveTombstoneHashes,
  getDataDir,
} from './store.mjs';
import { trySlugifyTopicName } from './text.mjs';
import { extractWikiLinks, listTopics, parseTopicMarkdown, writeTopicChecked } from './topics.mjs';

export const MAX_IMPORT_BYTES = 256 * 1024;
export const MAX_IMPORT_ITEMS = 100;
const VALID_CATEGORIES = new Set(['decision', 'lesson', 'architecture', 'workflow', 'note']);

function normalizeCategory(raw, fallback = 'lesson') {
  const clean = String(raw || '').trim().toLowerCase();
  if (VALID_CATEGORIES.has(clean)) return clean;
  const fb = String(fallback || '').trim().toLowerCase();
  return VALID_CATEGORIES.has(fb) ? fb : 'lesson';
}

function detectAutoMode(text) {
  const clean = text.replace(/^\uFEFF/, '').trimStart();
  if (clean.startsWith('---')) return 'topic';
  const lines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const bulletCount = lines.filter((l) => /^[-*]\s+/.test(l)).length;
  const hasH1 = lines.some((l) => /^#\s+/.test(l));
  const hasWiki = /\[\[[^\]\r\n]+\]\]/.test(clean);
  if (bulletCount === 0 && (hasH1 || hasWiki)) return 'topic';
  if (hasH1 && hasWiki && bulletCount <= 3) return 'topic';
  return 'memories';
}

function parseLeadingPrefixes(rawText, defaultWorkspace, defaultCategory) {
  let rest = String(rawText || '').trim();
  let workspace = defaultWorkspace || 'global';
  let category = defaultCategory || 'lesson';
  let customWsAssigned = false;

  // 提取前置 [日期] / [分类] / [工作区] 标记
  while (rest.startsWith('[')) {
    const m = rest.match(/^\[([^\]\r\n]{1,64})\]\s*/);
    if (!m) break;
    const token = m[1].trim();
    rest = rest.slice(m[0].length).trim();

    if (/^\d{4}-\d{2}-\d{2}/.test(token)) {
      continue;
    }
    const lower = token.toLowerCase();
    if (VALID_CATEGORIES.has(lower)) {
      category = lower;
    } else if (!customWsAssigned && token) {
      workspace = token;
      customWsAssigned = true;
    }
  }

  // 提取行内 #标签（排除 markdown 标题与纯数字颜色码）
  const tags = [];
  const tagSeen = new Set();
  rest = rest.replace(/(?:^|\s)#([^\s#`[\]()]{1,30})(?=\s|$)/g, (full, tagName) => {
    const cleanTag = tagName.trim();
    if (!cleanTag || /^[0-9a-f]{3,8}$/i.test(cleanTag)) return full;
    const key = cleanTag.toLowerCase();
    if (!tagSeen.has(key)) {
      tagSeen.add(key);
      tags.push(cleanTag);
    }
    return '';
  });

  // 剥离尾部常见 `(id:mem-xxx)` 导出后缀以免污染摘要
  rest = rest.replace(/\s*\(id:mem-[a-z0-9-]+\)\s*$/i, '').trim();

  return { text: rest, workspace, category, tags };
}

function parseMemoriesBlocks(rawText, defaultWorkspace, defaultCategory) {
  const marker = 'mask' + randomBytes(8).toString('hex');
  const marked = maskCredentials(rawText, marker).replace(/^\uFEFF/, '');
  const lines = marked.split(/\r?\n/);
  const rawItems = [];

  // 1. 优先解析无序列表项（含缩进子行作为 detail）
  let currentBullet = null;
  for (const line of lines) {
    const topMatch = line.match(/^[-*]\s+(.*\S.*)$/);
    if (topMatch) {
      if (currentBullet) rawItems.push(currentBullet);
      currentBullet = { head: topMatch[1].trim(), detailLines: [] };
      continue;
    }
    if (currentBullet) {
      const trimmed = line.trim();
      if (!trimmed) {
        rawItems.push(currentBullet);
        currentBullet = null;
      } else if (/^\s{2,}/.test(line) || !/^#{1,6}\s+/.test(trimmed)) {
        currentBullet.detailLines.push(trimmed.replace(/^[-*]\s+/, ''));
      } else {
        rawItems.push(currentBullet);
        currentBullet = null;
      }
    }
  }
  if (currentBullet) rawItems.push(currentBullet);

  // 2. 若无列表项，则按 ## / ### 小节拆分
  if (rawItems.length === 0) {
    let sec = null;
    for (const line of lines) {
      const hMatch = line.match(/^#{2,3}\s+(.*\S.*)$/);
      if (hMatch) {
        if (sec) rawItems.push(sec);
        sec = { head: hMatch[1].trim(), detailLines: [] };
        continue;
      }
      const trimmed = line.trim();
      if (sec && trimmed) {
        sec.detailLines.push(trimmed);
      }
    }
    if (sec) rawItems.push(sec);
  }

  // 3. 若仍为空，则按空行分段
  if (rawItems.length === 0) {
    const paras = marked
      .split(/\r?\n\s*\r?\n/)
      .map((p) => p.split(/\r?\n/).map((l) => l.trim()).filter(Boolean))
      .filter((arr) => arr.length > 0);
    for (const para of paras) {
      const first = para[0].replace(/^#\s+/, '').trim();
      if (!first) continue;
      rawItems.push({ head: first, detailLines: para.slice(1) });
    }
  }

  const parsedItems = [];
  for (const rawItem of rawItems) {
    const meta = parseLeadingPrefixes(rawItem.head, defaultWorkspace, defaultCategory);
    if (!meta.text) continue;

    // 兼容「摘要 — 细节」或「摘要：细节」写法（仅在未另行给出 detailLines 时保留整体或拆分）
    let summary = meta.text;
    let detail = rawItem.detailLines.join('\n').trim();
    const emDashIdx = summary.indexOf(' — ');
    if (emDashIdx > 0 && !detail) {
      detail = summary.slice(emDashIdx + 3).trim();
      summary = summary.slice(0, emDashIdx).trim();
    }
    if (!summary) continue;

    const hasSecret = rawItem.head.includes(marker) ||
      rawItem.detailLines.some(line => line.includes(marker)) ||
      meta.workspace !== redactText(meta.workspace);
    const display = value => value.replaceAll(marker, '[已隐藏]');
    parsedItems.push(
      redactFields({
        workspace: display(meta.workspace),
        category: meta.category,
        summary: display(summary),
        detail: display(detail),
        tags: meta.tags.map(display),
        hasSecret,
      })
    );
  }

  return parsedItems;
}

/**
 * 预览解析导入的 Markdown 内容，返回结构化预览与凭据拦截告警（绝不回显原始凭据）。
 * @param {string} rawMarkdown
 * @param {{
 *   mode?: 'auto'|'topic'|'memories',
 *   defaultWorkspace?: string,
 *   defaultCategory?: string,
 *   dataDir?: string
 * }} [opts]
 */
export function parseImportMarkdown(rawMarkdown, opts = {}) {
  const raw = String(rawMarkdown ?? '');
  if (!raw.trim()) {
    throw new Error('导入 Markdown 内容不能为空');
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_IMPORT_BYTES) {
    throw new Error('导入 Markdown 超过 256KB 上限，请分批导入');
  }

  const reqMode = ['auto', 'topic', 'memories'].includes(opts.mode) ? opts.mode : 'auto';
  const defaultWorkspace = String(opts.defaultWorkspace || '').trim() || 'global';
  const defaultCategory = normalizeCategory(opts.defaultCategory, 'lesson');
  const resolvedMode = reqMode === 'auto' ? detectAutoMode(raw) : reqMode;

  if (resolvedMode === 'topic') {
    const safeRaw = redactText(raw);
    const parsed = parseTopicMarkdown(safeRaw, '');
    let title = parsed.meta.title;
    let body = parsed.body;
    if (!title) {
      const h1Match = body.match(/^#\s+([^\r\n]+)(?:\r?\n|$)/);
      if (h1Match) {
        title = h1Match[1].trim();
        body = body.slice(h1Match[0].length).trim();
      }
    }
    if (!title) title = '未命名导入主题';
    if (!body) body = safeRaw.replace(/^\uFEFF/, '').trim();

    const workspaces =
      parsed.meta.workspaces.length > 0
        ? parsed.meta.workspaces
        : defaultWorkspace !== 'global'
          ? [defaultWorkspace]
          : [];
    const outLinks = extractWikiLinks(body);
    const hasSecret = raw !== safeRaw || workspaces.some(w => w !== redactText(w));

    let pin = parsed.meta.pin;
    let willOverwrite = false;
    let existingTitle = '';
    const slug = trySlugifyTopicName(title);
    if (opts.dataDir && slug && !hasSecret) {
      try {
        const index = listTopics(opts.dataDir);
        const existing = index.bySlug.get(slug) || index.aliasMap.get(slug);
        if (existing) {
          willOverwrite = true;
          existingTitle = existing.title;
          // 预览载荷会直接由面板提交回后端；若 Markdown 未声明 pin，则沿用既有置顶状态。
          if (existing.pin && !pin) {
            const header = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(safeRaw);
            const declaresPin = header && /^[ \t]*pin[ \t]*:/im.test(header[1]);
            pin = !declaresPin;
          }
          if (index.bySlug.has(slug) && slug !== existing.slug) title = existing.slug;
        }
      } catch {
        throw new Error('无法核对已有主题，请检查主题目录后重新预览');
      }
    }

    const topicPreview = redactFields({
      name: title,
      aliases: parsed.meta.aliases,
      workspaces,
      pin,
      content: body,
      outLinks,
      willOverwrite,
      existingTitle,
      hasSecret,
    });

    return {
      mode: reqMode,
      resolvedMode: 'topic',
      totalCount: 1,
      validCount: hasSecret ? 0 : 1,
      secretBlockedCount: hasSecret ? 1 : 0,
      truncatedCount: 0,
      topic: topicPreview,
      items: [],
    };
  }

  const allItems = parseMemoriesBlocks(raw, defaultWorkspace, defaultCategory);
  const truncatedCount = Math.max(0, allItems.length - MAX_IMPORT_ITEMS);
  const tombstoneHashes = opts.dataDir ? getActiveTombstoneHashes(opts.dataDir) : new Set();
  const items = allItems.slice(0, MAX_IMPORT_ITEMS).map((it) => {
    const tombstoneBlocked =
      tombstoneHashes.size > 0 &&
      tombstoneHashes.has(computeMemoryContentHash({
        workspace: it.workspace,
        summary: it.summary,
        detail: it.detail,
      }));
    return tombstoneBlocked ? { ...it, tombstoneBlocked: true } : it;
  });
  const secretBlockedCount = items.filter((it) => it.hasSecret).length;
  const tombstoneBlockedCount = items.filter((it) => !it.hasSecret && it.tombstoneBlocked).length;
  const validCount = items.length - secretBlockedCount - tombstoneBlockedCount;

  return {
    mode: reqMode,
    resolvedMode: 'memories',
    totalCount: items.length,
    validCount,
    secretBlockedCount,
    tombstoneBlockedCount,
    truncatedCount,
    topic: null,
    items,
  };
}

/**
 * 将已确认的 Markdown 导入结构化数据落盘到主题页或记忆流。
 * @param {string} [dataDir]
 * @param {{
 *   mode: 'topic'|'memories',
 *   topic?: { name: string, content: string, mode?: 'replace'|'append', aliases?: string[], workspaces?: string[], pin?: boolean },
 *   items?: Array<{ workspace?: string, category?: string, summary: string, detail?: string, tags?: string[] }>
 * }} [payload]
 */
export function commitImportData(dataDir = getDataDir(), payload = {}) {
  ensureStore(dataDir);
  const mode = payload?.mode;
  if (mode === 'topic') {
    const topic = payload?.topic;
    if (!topic || typeof topic !== 'object' || topic.hasSecret || !String(topic.name || '').trim() || !String(topic.content || '').trim()) {
      throw new Error('没有可导入的有效条目（请先移除含凭据内容或补充正文）');
    }
    const res = writeTopicChecked(dataDir, {
      name: topic.name,
      content: topic.content,
      mode: topic.mode === 'append' ? 'append' : 'replace',
      aliases: Array.isArray(topic.aliases) ? topic.aliases : [],
      workspaces: Array.isArray(topic.workspaces) ? topic.workspaces : [],
      ...(topic.pin === undefined ? {} : { pin: Boolean(topic.pin) }),
    }, topic.willOverwrite === false);
    return {
      ok: true,
      mode: 'topic',
      importedCount: 1,
      skippedCount: 0,
      skippedSecrets: 0,
      results: [{ title: redactText(res.title), slug: res.slug, action: res.action }],
    };
  }

  if (mode === 'memories') {
    const items = Array.isArray(payload?.items) ? payload.items : [];
    if (items.length === 0) {
      throw new Error('没有可导入的有效条目（请先移除含凭据内容或补充正文）');
    }
    if (items.length > MAX_IMPORT_ITEMS) {
      throw new Error('导入条目数量超过单次 100 条上限，请分批导入');
    }

    const tombstoneHashes = getActiveTombstoneHashes(dataDir);
    const results = [];
    let skippedSecrets = 0;
    let skippedTombstones = 0;
    let skippedEmpty = 0;

    for (const item of items) {
      const summary = String(item?.summary || '').trim();
      const detail = String(item?.detail || '').trim();
      const workspace = String(item?.workspace || '').trim() || 'global';
      const category = normalizeCategory(item?.category, 'lesson');
      const tags = Array.isArray(item?.tags)
        ? item.tags.map((t) => String(t || '').trim()).filter(Boolean)
        : [];

      if (!summary) {
        skippedEmpty += 1;
        continue;
      }
      const combined = [summary, detail, workspace, ...tags].join(' ');
      if (item?.hasSecret || combined !== redactText(combined)) {
        skippedSecrets += 1;
        continue;
      }
      if (
        item?.tombstoneBlocked ||
        tombstoneHashes.has(computeMemoryContentHash({ workspace, summary, detail }))
      ) {
        skippedTombstones += 1;
        continue;
      }

      const added = addMemory(dataDir, {
        workspace,
        category,
        summary,
        detail,
        tags,
      });
      results.push({ id: added.record.id, workspace: added.record.workspace, summary: added.record.summary });
    }

    if (results.length === 0) {
      throw new Error(
        skippedTombstones > 0
          ? '没有可导入的有效条目（包含已被遗忘墓碑拦截的重复条目）'
          : '没有可导入的有效条目（请先移除含凭据内容或补充正文）'
      );
    }

    return {
      ok: true,
      mode: 'memories',
      importedCount: results.length,
      skippedCount: skippedSecrets + skippedTombstones + skippedEmpty,
      skippedSecrets,
      skippedTombstones,
      results,
    };
  }

  throw new Error('无效的导入模式');
}
