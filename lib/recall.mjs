import fs from 'node:fs';
import os from 'node:os';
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
import { clipBlockSafe, tokenizeText, trySlugifyTopicName } from './text.mjs';
import { listTopics } from './topics.mjs';
import { formatShortDate } from './workspace.mjs';

/**
 * 综合子串命中与中文 2-gram / 词元重叠计算查询匹配得分；无匹配返回 0。
 * @param {string} text
 * @param {string[]} terms
 * @param {Set<string>} queryTokens
 * @param {string[]} [tags]
 * @returns {number}
 */
function scoreQueryMatch(text, terms, queryTokens, tags = []) {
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

  if (!transcriptPath || !fs.existsSync(transcriptPath)) {
    return '';
  }

  const raw = fs.readFileSync(transcriptPath, 'utf8');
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
        entries.push({ role: '用户', ts: obj.created_at || '', text: userText });
      }
    } else if (obj.type === 'PLANNER_RESPONSE' && typeof obj.content === 'string') {
      const assistantText = obj.content.trim();
      if (assistantText) {
        entries.push({ role: '助手', ts: obj.created_at || '', text: assistantText });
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
 * 先查 sessions.jsonl（支持前缀匹配），再兜底扫描 brain 目录（可通过 opts.brainDir 注入测试路径）。
 * @param {string} dataDir
 * @param {string} conversationId
 * @param {{ brainDir?: string }} [opts]
 * @returns {{ conversationId: string, transcriptPath: string, workspace?: string } | null}
 */
export function resolveConversationTranscript(dataDir, conversationId, opts = {}) {
  const target = String(conversationId || '').trim();
  if (!target) return null;

  const sessions = readSessions(dataDir);
  const sessionHit = sessions.find(
    (s) =>
      typeof s.conversationId === 'string' &&
      (s.conversationId === target || s.conversationId.startsWith(target))
  );
  if (sessionHit && sessionHit.transcriptPath && fs.existsSync(sessionHit.transcriptPath)) {
    return {
      conversationId: sessionHit.conversationId,
      transcriptPath: sessionHit.transcriptPath,
      workspace: sessionHit.workspace,
    };
  }

  const brainDir = opts.brainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
  if (!fs.existsSync(brainDir)) return null;

  const dirs = fs.readdirSync(brainDir, { withFileTypes: true }).filter((d) => d.isDirectory());
  const dirMatch = dirs.find(
    (d) => d.name === target || (target.length >= 6 && d.name.startsWith(target))
  );
  if (!dirMatch) return null;

  const candidate = path.join(brainDir, dirMatch.name, '.system_generated', 'logs', 'transcript.jsonl');
  if (!fs.existsSync(candidate)) return null;

  return {
    conversationId: dirMatch.name,
    transcriptPath: candidate,
    workspace: sessionHit?.workspace || '',
  };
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
  const terms = query ? query.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const queryTokens = query ? tokenizeText(query) : new Set();

  const blocks = [];

  // 若指定了 conversationId，优先拉取原话摘要
  if (params.conversationId) {
    const resolved = resolveConversationTranscript(dataDir, params.conversationId, {
      brainDir: params.brainDir,
    });
    if (!resolved) {
      blocks.push(`### 会话原话证据 (${params.conversationId})\n未找到该会话的本地 transcript.jsonl。`);
    } else {
      const excerpt = extractTranscriptExcerpt(resolved.transcriptPath);
      const wsLabel = resolved.workspace ? ` | 工作区:${resolved.workspace}` : '';
      blocks.push(
        `### 会话原话证据 (${resolved.conversationId}${wsLabel})\n` +
          (excerpt || '该会话日志为空或暂无用户/助手正文。')
      );
    }
  }

  // 1. 检索长期记忆条目
  let mems = getActiveMemories(dataDir, { includeForgotten });
  if (workspaceFilter) {
    mems = mems.filter((m) => (m.workspace || '').toLowerCase() === workspaceFilter.toLowerCase());
  }
  if (terms.length > 0 || queryTokens.size > 0) {
    mems = mems
      .map((m) => {
        const hay = [m.workspace, m.category, m.summary, m.detail, ...(m.tags || [])].join(' ');
        const hits = scoreQueryMatch(hay, terms, queryTokens, m.tags || []);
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
      matchedTopics = matchedTopics
        .map((t) => {
          const hay = [t.title, ...t.aliases, ...t.workspaces, t.body].join(' ');
          let score = scoreQueryMatch(hay, terms, queryTokens, [t.title, ...t.aliases]);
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
        const preview = clipBlockSafe(t.body || '（暂无正文）', 600);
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
        const bodyPreview = clipBlockSafe(ht.body || '（暂无正文）', 450);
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

  if (blocks.length === 0) {
    return '未查到匹配的跨工作区记忆或会话记录。';
  }

  return blocks.join('\n\n');
}
