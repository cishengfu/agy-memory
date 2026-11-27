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
import { formatShortDate } from './workspace.mjs';

/**
 * 计算文本对空格分词关键词的命中分数（仅返回全词命中或打分结果）。
 * @param {string} text
 * @param {string[]} terms
 * @returns {number}
 */
function scoreMatch(text, terms) {
  if (!terms.length) return 1;
  const lower = (text || '').toLowerCase();
  let hits = 0;
  for (const term of terms) {
    if (lower.includes(term)) hits += 1;
  }
  return hits;
}

/**
 * 按行或区块检索 Markdown 文本。
 * @param {string} body
 * @param {string[]} terms
 * @returns {string[]}
 */
function searchMarkdownLines(body, terms) {
  if (!body) return [];
  const lines = body.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!terms.length) return lines;
  return lines.filter((line) => scoreMatch(line, terms) === terms.length);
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
    (s) => s.conversationId === target || s.conversationId.startsWith(target)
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
  const dirMatch = dirs.find((d) => d.name === target || d.name.startsWith(target));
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
 * 综合检索跨工作区记忆、项目地图、偏好与会话索引；若传 conversationId 则附带原话证据。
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

  // 检索长期记忆条目
  let mems = getActiveMemories(dataDir, { includeForgotten });
  if (workspaceFilter) {
    mems = mems.filter((m) => (m.workspace || '').toLowerCase() === workspaceFilter.toLowerCase());
  }
  if (terms.length > 0) {
    mems = mems
      .map((m) => {
        const hay = [m.workspace, m.category, m.summary, m.detail, ...(m.tags || [])].join(' ');
        const hits = scoreMatch(hay, terms);
        return { m, hits };
      })
      .filter((x) => x.hits > 0)
      .sort((a, b) => b.hits - a.hits)
      .map((x) => x.m);
  }

  if (mems.length > 0) {
    const memLines = mems.slice(0, limit).map((m) => {
      const flags = [];
      if (m.forgotten) flags.push('已遗忘');
      if (m.supersedes) flags.push(`更正自:${m.supersedes}`);
      const flagText = flags.length ? ` [${flags.join(', ')}]` : '';
      const detailText = m.detail ? `\n  细节：${m.detail}` : '';
      return `- [${formatShortDate(m.ts)}][${m.workspace}][${m.category}] ${m.summary} (id:${m.id})${flagText}${detailText}`;
    });
    blocks.push(`### 跨工作区记忆条目 (${Math.min(mems.length, limit)}/${mems.length})\n${memLines.join('\n')}`);
  }

  // 检索项目地图（若指定了 workspaceFilter 则过滤区块）
  const projBody = stripTemplateNoise(readProjects(dataDir));
  if (projBody) {
    const sections = projBody.split(/\n(?=##\s+\[)/);
    const matchedSections = sections.filter((sec) => {
      if (workspaceFilter) {
        const firstLine = sec.split(/\r?\n/)[0] || '';
        if (!firstLine.toLowerCase().includes(`[${workspaceFilter.toLowerCase()}]`)) {
          return false;
        }
      }
      return terms.length === 0 || scoreMatch(sec, terms) > 0;
    });
    if (matchedSections.length > 0) {
      blocks.push(`### 项目地图匹配\n${matchedSections.join('\n\n')}`);
    }
  }

  // 检索长期偏好
  const prefBody = stripTemplateNoise(readPreferences(dataDir));
  if (prefBody && !workspaceFilter) {
    const matchedPrefs = searchMarkdownLines(prefBody, terms);
    if (matchedPrefs.length > 0) {
      blocks.push(`### 长期协作偏好\n${matchedPrefs.join('\n')}`);
    }
  }

  // 检索会话索引
  if (includeSessions) {
    let sess = readSessions(dataDir);
    if (workspaceFilter) {
      sess = sess.filter((s) => (s.workspace || '').toLowerCase() === workspaceFilter.toLowerCase());
    }
    if (terms.length > 0) {
      sess = sess.filter((s) => {
        const hay = [s.workspace, s.conversationId, s.lastUserInput].join(' ');
        return scoreMatch(hay, terms) > 0;
      });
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
