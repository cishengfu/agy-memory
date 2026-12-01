import fs from 'node:fs';
import { brainDirectory, isConversationId, readTranscriptTail, transcriptFile } from './transcript.mjs';
import { checkedPath } from './fs-safe.mjs';
import { extractL3ConversationExcerpt, searchL3Books } from './l3.mjs';
import { redactText } from './redact.mjs';
import path from 'node:path';
import {
  ensureStore,
  getActiveMemories,
  getDataDir,
  readPreferences,
  readProjects,
  readSessions,
  stripTemplateNoise,
} from './store.mjs';
import {
  buildIdfWeights,
  clipBlockSafe,
  parseSearchQuery,
  scoreQueryMatch,
  tokenizeText,
  trySlugifyTopicName,
} from './text.mjs';
import { listTopics } from './topics.mjs';
import { formatShortDate } from './workspace.mjs';

/**
 * 按行检索 Markdown 文本（与其他账本统一走 OR + 按分降序）。
 * @param {string} body
 * @param {string[]} terms
 * @param {Set<string>} queryTokens
 * @returns {string[]}
 */
function searchMarkdownLines(body, terms, queryTokens) {
  if (!body) return [];
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!terms.length && queryTokens.size === 0) return lines;
  return lines
    .map((line) => ({ line, score: scoreQueryMatch(line, terms, queryTokens) }))
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .map((x) => x.line);
}

/**
 * 解析并抽取单个 Antigravity transcript.jsonl 的核心对话内容（跳过工具噪音与 thinking）。
 * @param {string} transcriptPath
 * @param {{ maxTurns?: number, maxChars?: number }} [opts]
 * @returns {string}
 */
export function extractTranscriptExcerpt(transcriptPath, opts = {}) {
  const maxTurns = Number(opts.maxTurns) > 0 ? Number(opts.maxTurns) : 12;
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 4000;

  const raw = readTranscriptTail(transcriptPath, 1024 * 1024, brainDirectory(opts.brainDir));
  const entries = [];

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    if (obj.type === 'USER_INPUT' && typeof obj.content === 'string') {
      const match = obj.content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      const userText = (match ? match[1] : obj.content).trim();
      if (userText) {
        entries.push({ role: '用户', ts: obj.created_at || '', text: redactText(userText) });
      }
    } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string') {
      const assistantText = obj.content.trim();
      if (assistantText) {
        entries.push({ role: '助手', ts: obj.created_at || '', text: redactText(assistantText) });
      }
    }
  }

  if (entries.length === 0) return '';

  // 从后往前取最近 maxTurns 条对话，并严控总字符数
  const recent = entries.slice(-maxTurns);
  const formatted = [];
  let total = 0;

  for (let i = recent.length - 1; i >= 0; i--) {
    const item = recent[i];
    const shortTs = item.ts ? formatShortDate(item.ts) : '';
    const clippedBody = item.text.length > 900 ? item.text.slice(0, 897) + '...' : item.text;
    const block = `[${item.role}${shortTs ? ` ${shortTs}` : ''}] ${clippedBody}`;
    if (total + block.length > maxChars && formatted.length > 0) {
      break;
    }
    formatted.unshift(block);
    total += block.length + 2;
  }

  return formatted.join('\n\n').slice(0, maxChars);
}

/**
 * 定位指定 conversationId 的 transcript.jsonl 路径。
 * 在 brain 目录中匹配唯一会话，使用 sessions.jsonl 补充工作区资料（可通过 opts.brainDir 注入测试路径）。
 * @param {string} dataDir
 * @param {string} conversationId
 * @param {{ brainDir?: string }} [opts]
 * @returns {{ conversationId: string, transcriptPath: string, workspace?: string } | null}
 */
export function resolveConversationTranscript(dataDir, conversationId, opts = {}) {
  const target = String(conversationId || '').trim();
  if (!isConversationId(target)) return null;
  const root = brainDirectory(opts.brainDir);
  let dirs;
  try {
    dirs = fs.readdirSync(checkedPath(root), { withFileTypes: true })
      .filter(d => d.isDirectory() && isConversationId(d.name)).map(d => d.name);
  } catch {
    return null;
  }
  const sessions = readSessions(dataDir);
  const known = new Set(sessions.map(s => s.conversationId));
  const matches = dirs.includes(target) ? [target] :
    dirs.filter(id => id.startsWith(target) && (target.length >= 6 || known.has(id)));
  if (matches.length !== 1) return null;
  const id = matches[0];
  const candidate = path.join(root, id, '.system_generated', 'logs', 'transcript.jsonl');
  const file = transcriptFile(candidate, root, id);
  return file ? {
    conversationId: id, transcriptPath: file,
    workspace: sessions.find(s => s.conversationId === id)?.workspace || '',
  } : null;
}

/**
 * 综合检索跨工作区记忆、跨区主题页（含 1 跳 [[双链]] 自动展开）、项目地图、偏好与会话索引；
 * 若传 conversationId 则附带原话证据。
 * @param {string} [dataDir]
 * @param {{
 *   query?: string,
 *   workspace?: string,
 *   includeSessions?: boolean,
 *   includeForgotten?: boolean,
 *   conversationId?: string,
 *   books?: 'journal' | 'works' | 'both',
 *   dateFrom?: string,
 *   dateTo?: string,
 *   deviceId?: string,
 *   l3Dir?: string,
 *   extraL3Dirs?: string[],
 *   limit?: number,
 *   brainDir?: string
 * }} [params]
 * @returns {string}
 */
export function recallMemories(dataDir = getDataDir(), params = {}) {
  ensureStore(dataDir);
  const query = String(params.query || '').trim();
  const workspaceFilter = String(params.workspace || '').trim();
  const includeSessions = params.includeSessions !== false;
  const includeForgotten = Boolean(params.includeForgotten);
  const limit = Number(params.limit) > 0 ? Math.min(Number(params.limit), 30) : 10;
  const { terms, tokens: queryTokens } = parseSearchQuery(query);

  const blocks = [];

  // 若指定了 conversationId，优先拉取本机原话摘要，缺失时回退检索跨设备 L3 journal/
  if (params.conversationId) {
    const resolved = resolveConversationTranscript(dataDir, params.conversationId, {
      brainDir: params.brainDir,
    });
    if (resolved) {
      const excerpt = extractTranscriptExcerpt(resolved.transcriptPath, { brainDir: params.brainDir });
      const wsLabel = resolved.workspace ? ` | 工作区:${resolved.workspace}` : '';
      blocks.push(
        `### 会话原话证据 (${resolved.conversationId}${wsLabel})\n` +
          (excerpt || '该会话日志为空或暂无用户/助手正文。')
      );
    } else {
      const l3Excerpt = extractL3ConversationExcerpt(dataDir, params.conversationId, {
        l3Dir: params.l3Dir,
        extraL3Dirs: params.extraL3Dirs,
      });
      if (l3Excerpt.ambiguous) {
        blocks.push(
          `### 会话原话证据 (${params.conversationId})\n` +
            `L3 归档中前缀命中多个会话，请补充完整 conversationId：\n` +
            l3Excerpt.candidates.map((id) => `- ${id}`).join('\n')
        );
      } else if (l3Excerpt.found) {
        const metaParts = [];
        if (l3Excerpt.workspace) metaParts.push(`工作区:${l3Excerpt.workspace}`);
        if (l3Excerpt.deviceId) metaParts.push(`设备:${l3Excerpt.deviceId}`);
        const metaText = metaParts.length ? ` | ${metaParts.join(' | ')}` : '';
        blocks.push(
          `### 会话原话证据 (${l3Excerpt.conversationId}${metaText} | 来源:L3归档)\n${l3Excerpt.excerpt}`
        );
      } else {
        blocks.push(`### 会话原话证据 (${params.conversationId})\n未找到该会话的本地 transcript.jsonl 或 L3 原话档案。`);
      }
    }
  }

  // 1. 检索长期记忆条目
  let mems = getActiveMemories(dataDir, { includeForgotten });
  if (workspaceFilter) {
    mems = mems.filter((m) => (m.workspace || '').toLowerCase() === workspaceFilter.toLowerCase());
  }
  if (terms.length > 0 || queryTokens.size > 0) {
    const prepared = mems.map((m) => {
      const hay = [m.workspace, m.category, m.summary, m.detail, ...(m.tags || [])].join(' ');
      return { m, hay, docTokens: tokenizeText(hay, m.tags || []) };
    });
    const memIdf = prepared.length >= 2 ? buildIdfWeights(prepared.map((p) => p.docTokens)) : null;
    mems = prepared
      .map(({ m, hay }) => {
        const hits = scoreQueryMatch(hay, terms, queryTokens, m.tags || [], memIdf);
        return { m, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .map((x) => x.m);
  }

  const shownMems = mems.slice(0, limit);
  if (mems.length > 0) {
    const memLines = shownMems.map((m) => {
      const flags = [];
      if (m.forgotten) flags.push('已遗忘');
      if (m.supersedes) flags.push(`更正自:${m.supersedes}`);
      const flagText = flags.length ? ` [${flags.join(', ')}]` : '';
      const detailText = m.detail ? `\n  细节：${m.detail}` : '';
      return `- [${formatShortDate(m.ts)}][${m.workspace}][${m.category}] ${m.summary} (id:${m.id})${flagText}${detailText}`;
    });
    blocks.push(`### 跨工作区记忆条目 (${shownMems.length}/${mems.length})\n${memLines.join('\n')}`);
  }

  // 2. 检索跨区主题页 + 1 跳 [[双链]] 自动展开
  const topicIndex = listTopics(dataDir);
  if (topicIndex.topics.length > 0) {
    let matchedTopics = topicIndex.topics;
    if (workspaceFilter) {
      const wfLower = workspaceFilter.toLowerCase();
      matchedTopics = matchedTopics.filter(
        (t) =>
          t.workspaces.some((w) => w.toLowerCase() === wfLower) ||
          t.body.toLowerCase().includes(wfLower)
      );
    }
    if (terms.length > 0 || queryTokens.size > 0) {
      const qSlug = trySlugifyTopicName(query);
      const preparedTopics = matchedTopics.map((t) => {
        const hay = [t.title, ...t.aliases, ...t.workspaces, t.body].join(' ');
        return { t, hay, docTokens: tokenizeText(hay, [t.title, ...t.aliases]) };
      });
      const topicIdf =
        preparedTopics.length >= 2 ? buildIdfWeights(preparedTopics.map((p) => p.docTokens)) : null;
      matchedTopics = preparedTopics
        .map(({ t, hay }) => {
          let score = scoreQueryMatch(hay, terms, queryTokens, [t.title, ...t.aliases], topicIdf);
          if (qSlug && (t.slug === qSlug || t.titleSlug === qSlug || t.aliasSlugs.includes(qSlug))) {
            score += 10;
          }
          return { t, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.t);
    }

    const directTopics = matchedTopics.slice(0, 3);
    const visitedSlugs = new Set(directTopics.map((t) => t.slug));

    if (directTopics.length > 0) {
      const topicBlocks = directTopics.map((t) => {
        const metaParts = [];
        if (t.aliases.length > 0) metaParts.push(`别名:${t.aliases.join('/')}`);
        if (t.workspaces.length > 0) metaParts.push(`来源:${t.workspaces.join(',')}`);
        if (t.updated) metaParts.push(`更新:${t.updated}`);
        const outNames = t.outLinks.map((l) => `[[${l.raw}]]`).join(' ');
        const preview = clipBlockSafe(redactText(t.body || '（暂无正文）'), 600);
        return (
          `#### [[${t.title}]]${metaParts.length ? `（${metaParts.join('｜')}）` : ''}\n` +
          `${preview}` +
          (outNames ? `\n出链：${outNames}` : '')
        );
      });
      blocks.push(`### 跨区主题页匹配 (${directTopics.length}/${matchedTopics.length})\n${topicBlocks.join('\n\n')}`);
    }

    // 收集 1 跳候选：直接命中主题的出链 + 直接命中记忆 tags 对应的主题
    const hopTargets = [];
    const seenHop = new Set();
    const pushHopSlug = (rawSlug, via) => {
      if (!rawSlug) return;
      const target = topicIndex.bySlug.get(rawSlug) || topicIndex.aliasMap.get(rawSlug);
      if (!target || visitedSlugs.has(target.slug) || seenHop.has(target.slug)) return;
      seenHop.add(target.slug);
      hopTargets.push({ topic: target, via });
    };

    for (const dt of directTopics) {
      for (const link of dt.outLinks) {
        pushHopSlug(link.slug, `[[${dt.title}]]`);
      }
    }
    for (const m of shownMems) {
      if (!Array.isArray(m.tags)) continue;
      for (const tag of m.tags) {
        const ts = trySlugifyTopicName(tag);
        if (ts) pushHopSlug(ts, `记忆tag:${m.id}`);
      }
    }

    if (hopTargets.length > 0) {
      const hopChunks = [];
      let hopTotalChars = 0;
      for (const { topic: ht, via } of hopTargets.slice(0, 3)) {
        const wsStr = ht.workspaces.length > 0 ? `｜来源:${ht.workspaces.join(',')}` : '';
        const bodyPreview = clipBlockSafe(redactText(ht.body || '（暂无正文）'), 450);
        const chunk = `#### [[${ht.title}]]（经 ${via} 1跳展开${wsStr}）\n${bodyPreview}`;
        if (hopTotalChars + chunk.length > 1800 && hopChunks.length > 0) break;
        hopChunks.push(chunk);
        hopTotalChars += chunk.length + 2;
      }
      if (hopChunks.length > 0) {
        blocks.push(`### 1 跳关联主题（[[双链]] 展开）\n${hopChunks.join('\n\n')}`);
      }
    }
  }

  // 3. 检索项目地图（若指定了 workspaceFilter 则过滤区块）
  const projBody = stripTemplateNoise(readProjects(dataDir));
  if (projBody) {
    const sections = projBody.split(/\n(?=##\s+\[)/);
    const matchedSections = sections
      .filter((sec) => {
        if (workspaceFilter) {
          const firstLine = sec.split(/\r?\n/)[0] || '';
          if (!firstLine.toLowerCase().includes(`[${workspaceFilter.toLowerCase()}]`)) {
            return false;
          }
        }
        return true;
      })
      .map((sec) => ({ sec, score: scoreQueryMatch(sec, terms, queryTokens) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.sec);

    if (matchedSections.length > 0) {
      blocks.push(`### 项目地图匹配\n${matchedSections.join('\n\n')}`);
    }
  }

  // 4. 检索长期偏好
  const prefBody = stripTemplateNoise(readPreferences(dataDir));
  if (prefBody && !workspaceFilter) {
    const matchedPrefs = searchMarkdownLines(prefBody, terms, queryTokens);
    if (matchedPrefs.length > 0) {
      blocks.push(`### 长期协作偏好\n${matchedPrefs.join('\n')}`);
    }
  }

  // 5. 检索会话索引
  if (includeSessions) {
    let sess = readSessions(dataDir);
    if (workspaceFilter) {
      sess = sess.filter((s) => (s.workspace || '').toLowerCase() === workspaceFilter.toLowerCase());
    }
    if (terms.length > 0 || queryTokens.size > 0) {
      sess = sess
        .map((s) => {
          const hay = [s.workspace, s.conversationId, s.lastUserInput].join(' ');
          return { s, score: scoreQueryMatch(hay, terms, queryTokens) };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score)
        .map((x) => x.s);
    }
    if (sess.length > 0) {
      const sessLines = sess.slice(0, limit).map((s) => {
        const snippet = s.lastUserInput ? ` — ${s.lastUserInput}` : '';
        return `- [${formatShortDate(s.updatedAt)}][${s.workspace}] id:${s.conversationId} (${s.turns || 1}轮)${snippet}`;
      });
      blocks.push(`### 会话索引 (${Math.min(sess.length, limit)}/${sess.length})\n${sessLines.join('\n')}`);
    }
  }

  // 6. 可选 L3 原话级双册流式检索（仅显式传 books 时触发，平时零接触）
  if (params.books === 'journal' || params.books === 'works' || params.books === 'both') {
    const l3Res = searchL3Books(dataDir, {
      books: params.books,
      query,
      workspace: workspaceFilter,
      conversationId: params.conversationId,
      deviceId: params.deviceId,
      dateFrom: params.dateFrom,
      dateTo: params.dateTo,
      limit,
      l3Dir: params.l3Dir,
      extraL3Dirs: params.extraL3Dirs,
    });
    blocks.push(l3Res.markdown);
  }

  if (blocks.length === 0) {
    return '未查到匹配的跨工作区记忆或会话记录。';
  }

  return redactText(blocks.join('\n\n'));
}