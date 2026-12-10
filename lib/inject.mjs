import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redactText } from './redact.mjs';
import {
  ensureStore,
  getActiveMemories,
  getDataDir,
  parseProjects,
  readPreferences,
  readProjects,
  readSessions,
  readState,
  stripTemplateNoise,
} from './store.mjs';
import { clipBlockSafe, clipSafe, sliceUnits } from './text.mjs';
import { listTopics } from './topics.mjs';
import { detectWorkspace, formatShortDate } from './workspace.mjs';

export const DEFAULT_SESSION_MAX_CHARS = 4500;
export const DEFAULT_COMPACT_MAX_CHARS = 2600;
export const DEFAULT_TOPIC_ROADMAP_LIMIT = 8;
export const DEFAULT_TOPIC_ROADMAP_MAX_CHARS = 640;
export const DEFAULT_COMPACT_TOPIC_LIMIT = 5;
export const DEFAULT_COMPACT_TOPIC_MAX_CHARS = 380;
export const MAX_SAFE_SESSION_CHARS = 6500;
export const MAX_SAFE_COMPACT_CHARS = 4000;
export const MAX_SAFE_TOPIC_LIMIT = 20;
export const MAX_SAFE_TOPIC_MAX_CHARS = 1400;
export const AUDIT_REMINDER_BUDGET_RATIO = 0.85;
export const AUDIT_REMINDER_INTERVAL_DAYS = 14;
export const AUDIT_REMINDER_MIN_MEMORIES_IF_NEVER_AUDITED = 15;

function clampBudgetInt(val, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.max(min, Math.min(max, Math.round(n)));
}

/**
 * 严格只读读取可选的 ~/.agy-memory/config.json 预算覆盖配置（带安全上下限钳制，绝不跟随符号链接或自动写盘）。
 * @param {string} [dataDir]
 * @param {{
 *   sessionMaxChars?: number,
 *   compactMaxChars?: number,
 *   topicLimit?: number,
 *   topicMaxChars?: number,
 *   compactTopicLimit?: number,
 *   compactTopicMaxChars?: number
 * }} [overrides]
 * @returns {{
 *   sessionMaxChars: number,
 *   compactMaxChars: number,
 *   topicLimit: number,
 *   topicMaxChars: number,
 *   compactTopicLimit: number,
 *   compactTopicMaxChars: number,
 *   hasConfigOverride: boolean
 * }}
 */
export function resolveInjectBudgets(dataDir = getDataDir(), overrides = {}) {
  const cfg = {};
  let hasConfigOverride = false;
  try {
    const cfgPath = path.join(dataDir, 'config.json');
    const st = fs.lstatSync(cfgPath, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink() && st.size <= 65536) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rules = [
          ['sessionMaxChars', 1200, MAX_SAFE_SESSION_CHARS],
          ['compactMaxChars', 800, MAX_SAFE_COMPACT_CHARS],
          ['topicLimit', 2, MAX_SAFE_TOPIC_LIMIT],
          ['topicMaxChars', 200, MAX_SAFE_TOPIC_MAX_CHARS],
          ['compactTopicLimit', 2, MAX_SAFE_TOPIC_LIMIT],
          ['compactTopicMaxChars', 160, MAX_SAFE_TOPIC_MAX_CHARS],
        ];
        for (const [key, min, max] of rules) {
          const clamped = clampBudgetInt(parsed[key], min, max);
          if (clamped !== null) {
            cfg[key] = clamped;
            hasConfigOverride = true;
          }
        }
      }
    }
  } catch {
    // 损坏或无权限读取 config.json 时安全回退默认值，绝不阻断会话
  }

  const pick = (key, fallback) => {
    const ov = Number(overrides?.[key]);
    if (Number.isFinite(ov) && ov > 0) return Math.round(ov);
    return cfg[key] ?? fallback;
  };

  return {
    sessionMaxChars: pick('sessionMaxChars', DEFAULT_SESSION_MAX_CHARS),
    compactMaxChars: pick('compactMaxChars', DEFAULT_COMPACT_MAX_CHARS),
    topicLimit: pick('topicLimit', DEFAULT_TOPIC_ROADMAP_LIMIT),
    topicMaxChars: pick('topicMaxChars', DEFAULT_TOPIC_ROADMAP_MAX_CHARS),
    compactTopicLimit: pick('compactTopicLimit', DEFAULT_COMPACT_TOPIC_LIMIT),
    compactTopicMaxChars: pick('compactTopicMaxChars', DEFAULT_COMPACT_TOPIC_MAX_CHARS),
    hasConfigOverride,
  };
}

/**
 * 检测各子板块路标是否已触顶省略（偏好的「另有 N 条」、项目的「另有 N 个工作区」、主题数量超限）。
 * @param {{ prefLines?: string, projLines?: string, topicLines?: string, totalTopicCount?: number }} [params]
 * @returns {Array<{ section: string, label: string, omitted: number, total?: number, detail: string }>}
 */
export function detectSectionOverflows({
  prefLines = '',
  projLines = '',
  topicLines = '',
  totalTopicCount = 0,
} = {}) {
  const overflows = [];
  const prefMatch = String(prefLines || '').match(/另有\s*(\d+)\s*条偏好/);
  if (prefMatch) {
    const omitted = Number(prefMatch[1]);
    overflows.push({
      section: 'preferences',
      label: '长期协作偏好',
      omitted,
      detail: `长期协作偏好路标已触顶，另有 ${omitted} 条被省略`,
    });
  }
  const projMatch = String(projLines || '').match(/另有\s*(\d+)\s*个工作区/);
  if (projMatch) {
    const omitted = Number(projMatch[1]);
    overflows.push({
      section: 'projects',
      label: '跨工作区项目地图',
      omitted,
      detail: `项目地图路标已触顶，另有 ${omitted} 个工作区被省略`,
    });
  }
  const totalTopics = Number(totalTopicCount) || 0;
  if (totalTopics > 0) {
    const rendered = topicLines ? String(topicLines).split('\n').filter(Boolean).length : 0;
    if (rendered < totalTopics) {
      const omitted = totalTopics - rendered;
      overflows.push({
        section: 'topics',
        label: '跨区主题',
        omitted,
        total: totalTopics,
        detail: `跨区主题路标已触顶（展示 ${rendered}/${totalTopics} 篇，另有 ${omitted} 篇被省略）`,
      });
    }
  }
  return overflows;
}

/**
 * 将 preferences.md 投影为自适应极薄摘要路标：剥离冗长 — detail、最新优先、
 * 超预算时动态收缩并附「另有 N 条偏好」提示，绝不腰斩最新偏好。
 * @param {string} rawPreferences
 * @param {{ maxSummaryLen?: number, maxChars?: number }} [opts]
 * @returns {string}
 */
export function formatPreferenceRoadmapLines(rawPreferences, opts = {}) {
  const baseMaxLen = Number(opts.maxSummaryLen) > 0 ? Number(opts.maxSummaryLen) : 120;
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 950;
  const cleaned = stripTemplateNoise(redactText(rawPreferences));
  if (!cleaned) return '';

  const parsed = [];
  const rawLines = cleaned.split(/\r?\n/);
  for (let idx = 0; idx < rawLines.length; idx++) {
    const line = rawLines[idx].trim();
    if (!line) continue;

    let body = line.replace(/^[-*]\s+/, '').trim();
    let dateStr = '';
    const dateMatch = body.match(/[（(]更新[：:](\d{4}-\d{2}-\d{2})[）)]\s*$/);
    if (dateMatch) {
      dateStr = dateMatch[1];
      body = body.slice(0, dateMatch.index).trim();
    }

    const dashIdx = body.indexOf(' — ');
    const summary = (dashIdx >= 0 ? body.slice(0, dashIdx).trim() : body) || body;
    if (!summary) continue;

    const ts = dateStr ? Date.parse(`${dateStr}T00:00:00Z`) : 0;
    parsed.push({
      summary,
      dateTag: dateStr ? `（${dateStr.slice(5)}）` : '',
      ts: Number.isFinite(ts) ? ts : 0,
      idx,
    });
  }

  if (parsed.length === 0) return '';

  const sorted = [...parsed].sort((a, b) => {
    if (a.ts !== b.ts) return b.ts - a.ts;
    return b.idx - a.idx;
  });

  let effectiveMaxLen = baseMaxLen;
  if (sorted.length > 8) {
    const perItemBudget = Math.floor((maxChars - 90) / sorted.length) - 16;
    effectiveMaxLen = Math.max(48, Math.min(baseMaxLen, perItemBudget));
  }

  const formattedLines = sorted.map(
    (item) => `- ${clipSafe(item.summary, effectiveMaxLen)}${item.dateTag}`
  );

  const kept = [];
  let used = 0;
  let omitted = 0;

  for (let i = 0; i < formattedLines.length; i++) {
    const line = formattedLines[i];
    const addLen = kept.length > 0 ? line.length + 1 : line.length;
    const remainCount = formattedLines.length - i - 1;
    const hintReserve = remainCount > 0 ? 44 : 0;
    if (used + addLen + hintReserve <= maxChars || kept.length === 0) {
      kept.push(line);
      used += addLen;
    } else {
      omitted = formattedLines.length - i;
      break;
    }
  }

  if (omitted > 0) {
    const makeHint = (n) => `- ...另有 ${n} 条偏好，按需调用 memory_recall 查看`;
    while (kept.length > 1 && used + makeHint(omitted).length + 1 > maxChars) {
      const removed = kept.pop();
      used -= removed.length + 1;
      omitted += 1;
    }
    const finalHint = makeHint(omitted);
    if (used + finalHint.length + 1 <= maxChars) {
      kept.push(finalHint);
    }
  }

  return kept.join('\n');
}

/**
 * 将 projects.md 投影为自适应极薄单行路标：本区置顶，超预算时自动收缩摘要或附「另有 N 个工作区」提示，绝不生硬腰斩。
 * @param {string} rawProjects
 * @param {string} currentWorkspaceName
 * @param {{ maxSummaryLen?: number, maxChars?: number }} [opts]
 * @returns {string}
 */
export function formatProjectRoadmapLines(rawProjects, currentWorkspaceName, opts = {}) {
  const baseMaxLen = Number(opts.maxSummaryLen) > 0 ? Number(opts.maxSummaryLen) : 95;
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : 1100;
  const items = parseProjects(redactText(rawProjects));
  if (items.length === 0) return '';

  const parseTs = (raw) => {
    if (!raw) return 0;
    const ms = Date.parse(String(raw).trim().replace(' ', 'T'));
    return Number.isFinite(ms) ? ms : 0;
  };

  const sorted = [...items].sort((a, b) => {
    const aIsCur = a.workspace === currentWorkspaceName ? 1 : 0;
    const bIsCur = b.workspace === currentWorkspaceName ? 1 : 0;
    if (aIsCur !== bIsCur) return bIsCur - aIsCur;
    return parseTs(b.updatedAt) - parseTs(a.updatedAt);
  });

  // 当项目数较多时，按预算动态收缩非本区工作区摘要长度（最低 36 字符）
  let otherMaxLen = baseMaxLen;
  if (sorted.length > 6) {
    const perItemBudget = Math.floor((maxChars - 90) / sorted.length) - 34;
    otherMaxLen = Math.max(36, Math.min(baseMaxLen, perItemBudget));
  }

  const formattedLines = sorted.map((p) => {
    const isCur = p.workspace === currentWorkspaceName;
    const scopeTag = isCur ? `本区:${p.workspace}` : `其他工作区:${p.workspace}`;
    const shortSummary = clipSafe(p.summary || '（暂无现状描述）', isCur ? baseMaxLen : otherMaxLen);
    const dateMatch = String(p.updatedAt || '').match(/\d{4}-(\d{2}-\d{2})/);
    const dateTag = dateMatch ? `（更新:${dateMatch[1]}）` : '';
    return `- [${scopeTag}] ${shortSummary}${dateTag}`;
  });

  const kept = [];
  let used = 0;
  let omitted = 0;

  for (let i = 0; i < formattedLines.length; i++) {
    const line = formattedLines[i];
    const addLen = kept.length > 0 ? line.length + 1 : line.length;
    const remainCount = formattedLines.length - i - 1;
    const hintReserve = remainCount > 0 ? 44 : 0;
    if (used + addLen + hintReserve <= maxChars || kept.length === 0) {
      kept.push(line);
      used += addLen;
    } else {
      omitted = formattedLines.length - i;
      break;
    }
  }

  if (omitted > 0) {
    const hint = `- ...另有 ${omitted} 个工作区，按需调用 memory_recall 查看`;
    while (kept.length > 1 && used + hint.length + 1 > maxChars) {
      const removed = kept.pop();
      used -= removed.length + 1;
      omitted += 1;
    }
    const finalHint = `- ...另有 ${omitted} 个工作区，按需调用 memory_recall 查看`;
    if (used + finalHint.length + 1 <= maxChars) {
      kept.push(finalHint);
    }
  }

  return kept.join('\n');
}

/**
 * 格式化跨区主题页极薄无结论路标（最多 limit 条；严禁泄露正文结论；无主题时返回空串）。
 * @param {string} [dataDir]
 * @param {{ limit?: number, maxChars?: number }} [opts]
 * @returns {string}
 */
export function formatTopicRoadmapLines(dataDir = getDataDir(), opts = {}) {
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : DEFAULT_TOPIC_ROADMAP_LIMIT;
  const maxChars = Number(opts.maxChars) > 0 ? Number(opts.maxChars) : DEFAULT_TOPIC_ROADMAP_MAX_CHARS;
  const topics = Array.isArray(opts.topics) ? opts.topics : listTopics(dataDir).topics;
  if (topics.length === 0) return '';

  const sorted = [...topics].sort((a, b) => {
    if (a.pin !== b.pin) return a.pin ? -1 : 1;
    const dateCmp = String(b.updated || '').localeCompare(String(a.updated || ''));
    if (dateCmp !== 0) return dateCmp;
    if (b.inLinks.length !== a.inLinks.length) return b.inLinks.length - a.inLinks.length;
    return a.title.localeCompare(b.title);
  });

  const out = [];
  let used = 0;
  for (const t of sorted.slice(0, limit)) {
    const aliasHint = t.aliases.length > 0 ? ` [别名:${t.aliases.slice(0, 2).join('/')}]` : '';
    const dateMatch = String(t.updated || '').match(/\d{4}-(\d{2}-\d{2})/);
    const dateStr = dateMatch ? dateMatch[1] : '未标日期';
    const pinMark = t.pin ? '📌' : '';
    const line = redactText(`- ${pinMark}[[${t.title}]]${aliasHint}（更新:${dateStr}｜入链:${t.inLinks.length}）`);
    const addLen = out.length > 0 ? line.length + 1 : line.length;
    if (used + addLen > maxChars && out.length > 0) break;
    out.push(line);
    used += addLen;
  }

  return out.join('\n');
}

/**
 * 将长 UUID 记忆 ID 压缩为 8 位十六进制短前缀（如 mem-20261208-0a2070a8），
 * 减少开场注入噪音，同时与 memory_recall/memory_forget/supersedes 前缀匹配兼容。
 * @param {string} id
 * @returns {string}
 */
export function formatShortMemoryId(id) {
  const raw = String(id || '').trim();
  const m = raw.match(/^(mem-\d{8}-)([0-9a-f]{9,})$/i);
  return m ? `${m[1]}${m[2].slice(0, 8)}` : raw;
}

/**
 * 按本区优先挑选活跃记忆条目并格式化为单行摘要列表。
 * 跨工作区条目严格封顶（<= otherLimit 且每个非当前工作区最多 maxPerOtherWs 条），
 * 避免单个高活跃其他项目刷屏霸占开场注入。
 * @param {Array<object>} activeMemories
 * @param {string} currentWorkspaceName
 * @param {{ totalLimit?: number, sameLimit?: number, otherLimit?: number, maxPerOtherWs?: number, maxSummaryLen?: number }} [opts]
 * @returns {string}
 */
export function formatMemoryDigestLines(activeMemories, currentWorkspaceName, opts = {}) {
  if (!activeMemories.length) return '';
  const totalLimit = Number(opts.totalLimit) > 0 ? Number(opts.totalLimit) : 8;
  const sameLimit = Number(opts.sameLimit) > 0 ? Number(opts.sameLimit) : 4;
  const otherLimit = Number(opts.otherLimit) >= 0 && opts.otherLimit !== undefined ? Number(opts.otherLimit) : 4;
  const maxPerOtherWs = Number(opts.maxPerOtherWs) > 0 ? Number(opts.maxPerOtherWs) : 2;
  const maxSummaryLen = Number(opts.maxSummaryLen) > 0 ? Number(opts.maxSummaryLen) : 100;

  const sameWs = activeMemories.filter((m) => m.workspace === currentWorkspaceName);
  const otherWs = activeMemories.filter((m) => m.workspace !== currentWorkspaceName);

  const pickedSame = sameWs.slice(0, Math.min(sameLimit, totalLimit));
  const pickedOther = [];
  const otherCounts = new Map();
  for (const m of otherWs) {
    if (pickedOther.length >= otherLimit) break;
    const wsKey = m.workspace || 'global';
    const count = otherCounts.get(wsKey) || 0;
    if (count >= maxPerOtherWs) continue;
    pickedOther.push(m);
    otherCounts.set(wsKey, count + 1);
  }

  // 若总数仍有余量，仅继续从当前工作区补齐，绝不放宽跨工作区限流
  if (pickedSame.length + pickedOther.length < totalLimit && sameWs.length > pickedSame.length) {
    const extraSameCount = Math.min(totalLimit - pickedSame.length - pickedOther.length, sameWs.length - pickedSame.length);
    pickedSame.push(...sameWs.slice(pickedSame.length, pickedSame.length + extraSameCount));
  }

  const picked = [...pickedSame, ...pickedOther].slice(0, totalLimit);

  return picked
    .map((m) => {
      const dateStr = formatShortDate(m.ts);
      const scopeTag =
        m.workspace === currentWorkspaceName ? `本区:${m.workspace}` : `其他工作区:${m.workspace}`;
      const shortSummary = clipSafe(redactText(m.summary), maxSummaryLen);
      return `- [${dateStr}][${scopeTag}][${m.category}] ${shortSummary} (id:${formatShortMemoryId(m.id)})`;
    })
    .join('\n');
}

/**
 * 评估是否需要在 SessionStart 开场注入末尾附带极薄清醒梦体检轻提醒（仅提醒，不自动删改）。
 * @param {{
 *   injectedChars?: number,
 *   maxChars?: number,
 *   hasTruncation?: boolean,
 *   activeMemories?: Array<object>,
 *   state?: object | null,
 *   now?: Date | string | number
 * }} [params]
 * @returns {{ shouldRemind: boolean, reasons: string[], line: string }}
 */
export function evaluateAuditReminder({
  injectedChars = 0,
  maxChars = DEFAULT_SESSION_MAX_CHARS,
  hasTruncation = false,
  compactChars = 0,
  compactMaxChars = DEFAULT_COMPACT_MAX_CHARS,
  compactHasTruncation = false,
  sectionOverflows = [],
  activeMemories = [],
  state = null,
  pendingDreamProposalCount = 0,
  now = new Date(),
} = {}) {
  const parsedNow = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isFinite(parsedNow.getTime()) ? parsedNow.getTime() : Date.now();
  const reasons = [];

  const ratio = maxChars > 0 ? injectedChars / maxChars : 0;
  if (hasTruncation || ratio >= AUDIT_REMINDER_BUDGET_RATIO) {
    reasons.push(`开场注入预算已占 ${Math.min(100, Math.round(ratio * 100))}%`);
  }

  const compactRatio = compactMaxChars > 0 ? compactChars / compactMaxChars : 0;
  if (compactHasTruncation) {
    reasons.push('压缩重注已触发截断');
  } else if (compactRatio >= AUDIT_REMINDER_BUDGET_RATIO) {
    reasons.push(`压缩重注预算已占 ${Math.min(100, Math.round(compactRatio * 100))}%`);
  }

  if (Array.isArray(sectionOverflows) && sectionOverflows.length > 0) {
    reasons.push(`${sectionOverflows.map((o) => o.label).join('、')}路标已出现省略`);
  }

  const rawLastAudit = state?.lastAuditAt ? String(state.lastAuditAt).trim().replace(' ', 'T') : '';
  const lastAuditMs = rawLastAudit ? Date.parse(rawLastAudit) : NaN;
  if (Number.isFinite(lastAuditMs)) {
    const days = Math.floor((nowMs - lastAuditMs) / 86400000);
    if (days >= AUDIT_REMINDER_INTERVAL_DAYS && (activeMemories.length > 0 || injectedChars > 0)) {
      reasons.push(`距上次体检已满 ${days} 天`);
    }
  } else if (activeMemories.length >= AUDIT_REMINDER_MIN_MEMORIES_IF_NEVER_AUDITED) {
    let earliestMs = Infinity;
    for (const m of activeMemories) {
      const ts = m?.ts ? Date.parse(String(m.ts).trim().replace(' ', 'T')) : NaN;
      if (Number.isFinite(ts) && ts < earliestMs) {
        earliestMs = ts;
      }
    }
    if (Number.isFinite(earliestMs) && Math.floor((nowMs - earliestMs) / 86400000) >= AUDIT_REMINDER_INTERVAL_DAYS) {
      reasons.push(`已累计 ${activeMemories.length} 条活跃记忆且超过 ${AUDIT_REMINDER_INTERVAL_DAYS} 天未体检`);
    }
  }

  if (Number(pendingDreamProposalCount) > 0) {
    reasons.push(`有 ${Math.floor(Number(pendingDreamProposalCount))} 条清醒梦整理提案待审阅`);
  }

  if (reasons.length === 0) {
    return { shouldRemind: false, reasons: [], line: '' };
  }

  const actionHint = Number(pendingDreamProposalCount) > 0
    ? '可在哈基秘书面板或调用 memory_dream 查看并确认落盘（绝不静默删改）'
    : '建议适时调用 memory_audit 执行零 LLM 只读体检（仅提醒，不自动删改）';

  return {
    shouldRemind: true,
    reasons,
    line: `[清醒梦哨兵] ${reasons.join('，')}；${actionHint}。`,
  };
}

export const FAMILY_PLUGIN_CATALOG = [
  { id: 'agy-memory', name: '哈基秘书', group: 'panel', tip: '跨工作区长期记忆（记偏好/决策/踩坑）' },
  { id: 'agy-scratchpad', name: '哈基随笔', group: 'panel', tip: '随手记临时灵感与延后待办' },
  { id: 'agy-ctx-guard', name: '哈基哨兵', group: 'panel', tip: '看上下文水位、收件箱与防失忆提醒' },
  { id: 'agy-engineer', name: '哈基工程师', group: 'panel', tip: '大工程战情卡、技能军火库与学教程防学歪' },
  { id: 'agy-teacher', name: '哈基老师', group: 'panel', tip: '二八拆解学习计划 + FSRS-7 抽查复习卡' },
  { id: 'agy-pulse', name: '哈基信使', group: 'panel', tip: 'GitHub/RSS/本地仓库零 Token 情报追踪' },
  { id: 'agy-pocket', name: '随身哈基米', group: 'panel', tip: 'U 盘加密打包随身带走整套配置与记忆' },
  { id: 'farsight', name: '远视主义', group: 'rule', tip: '动工先对齐终局、切最小切片并顺手留扩展门' },
  { id: 'zh-cn-output', name: '简体中文约定', group: 'rule', tip: '默认全简体中文回复、进度提示与注释' },
  { id: 'auto-grill-me', name: '灵魂拷问', group: 'rule', tip: '需求模糊时先提 1–2 个关键拍板问题' },
  { id: 'personal-audit', name: '审计规矩', group: 'rule', tip: '轻量安全边界与反过度防御自检' },
  { id: 'haji-ui-craft', name: '界面工坊', group: 'craft', tip: '做网页/App 面板去 AI 味、补齐明暗主题与微动效' },
  { id: 'haji-game-craft', name: '游戏创作', group: 'craft', tip: '做小游戏调手感、音效、镜头与关卡节奏' },
  { id: 'haji-music-craft', name: '音乐创作', group: 'craft', tip: '游戏动态配乐与旁白混音避让' },
  { id: 'haji-video-craft', name: '视频创作', group: 'craft', tip: 'Remotion 宣传片与 AIGC 视频分镜/配音' },
  { id: 'haji-writing-craft', name: '文字创作', group: 'craft', tip: '写小说/剧本/长文去 AI 腔、增活人感' },
  { id: 'haji-family-brand', name: '家族规范', group: 'craft', tip: '自制同款白猫插件时的视觉与命名规范' },
];

/**
 * 严格只读探测本机已安装的哈基家族成员（不跟随符号链接，异常静默回退 []）。
 * @param {string} [pluginsDir]
 * @returns {Array<{ id: string, name: string, group: 'panel' | 'rule' | 'craft', tip: string }>}
 */
export function detectInstalledFamilyPlugins(pluginsDir) {
  try {
    const resolvedDir =
      pluginsDir || process.env.AGY_PLUGINS_DIR || path.join(os.homedir(), '.gemini', 'config', 'plugins');
    if (!resolvedDir) return [];
    const rootStat = fs.lstatSync(resolvedDir, { throwIfNoEntry: false });
    if (!rootStat || !rootStat.isDirectory() || rootStat.isSymbolicLink()) return [];

    const installed = [];
    for (const item of FAMILY_PLUGIN_CATALOG) {
      const subDir = path.join(resolvedDir, item.id);
      const subStat = fs.lstatSync(subDir, { throwIfNoEntry: false });
      if (!subStat || !subStat.isDirectory() || subStat.isSymbolicLink()) continue;
      const manifestStat = fs.lstatSync(path.join(subDir, 'plugin.json'), { throwIfNoEntry: false });
      if (!manifestStat || !manifestStat.isFile() || manifestStat.isSymbolicLink()) continue;
      installed.push(item);
    }
    return installed;
  } catch {
    return [];
  }
}

/**
 * 生成首次启用时的极简引导提示（仅首次会话注入一次，不打扰后续对话）。
 * 检测到套装时也仅展示 3–4 行名片级轻提示，完整清单留给按需触发的 `haji-family-guide`。
 * @param {{ pluginsDir?: string }} [opts]
 * @returns {string}
 */
export function buildOnboardingNotice(opts = {}) {
  const installed = detectInstalledFamilyPlugins(opts?.pluginsDir);
  const companions = installed.filter((item) => item.id !== 'agy-memory');

  if (companions.length === 0) {
    return [
      '这是用户安装「哈基秘书 · AGY Memory」后的首次启用会话（本提示仅出现一次）。请在本次回复末尾用 3–4 行自然友好地向用户说明：',
      '1. 个人记忆账本已独立保存在 `~/.agy-memory/`（与插件代码分离，更新或重装插件不丢数据）；',
      '2. 跨设备同步与备份建议：多机同步推荐把 `~/.agy-memory/` 接入私有 Git 仓库（保留完整变更历史、避免网盘并发冲突），大容量云盘（如 Google Drive）适合用于定时打包冷备份；',
      '3. 可先用 2 分钟告诉 AI 你的偏好完成建档，以后随时说「哈基教程」查看完整用法（如有更习惯的同步或备份方式也可随时调整）。',
    ].join('\n');
  }

  return [
    `这是用户安装「哈基家族套装」（${installed.length} 位成员）后的首次启用会话（仅提示这一次，后续对话 0 额外占用）。`,
    '请先正常简短回应用户；然后在末尾仅用 3–4 行超简短轻卡片欢迎（严禁逐个展开全部插件清单）：',
    '1. **就绪与存盘**：已识别 ${installed.length} 位哈基成员；记忆独立存于 `~/.agy-memory/`（重装不丢，支持私有 Git 同步或云盘冷备）。',
    '2. **怎么开始**：说「**给我做个 2 分钟入职建档**」记住你的习惯；随时说「**哈基教程**」或「**Antigravity 怎么汉化**」按需看完整速查表。',
    '3. **零负担说明**：各领域工艺平时静默按需加载、不干活不烧 Token，用不上的也可在左侧 Customizations 页随时单独开关。',
  ].join('\n').replace('${installed.length}', String(installed.length));
}

/**
 * 生成 SessionStart 一次性注入文本，严控篇幅并强制标注工作区防串台边界。
 * 若全部账本尚无任何有效内容且未开启首次引导，返回空字符串以避免无效注入。
 *
 * @param {string} [dataDir]
 * @param {{ conversationId?: string, workspacePaths?: string[], cwd?: string, maxChars?: number, includeOnboarding?: boolean }} [input]
 * @returns {string}
 */
export function buildSessionStartContext(dataDir = getDataDir(), input = {}) {
  ensureStore(dataDir);
  const budgets = resolveInjectBudgets(dataDir, { sessionMaxChars: input.maxChars });
  const maxChars = budgets.sessionMaxChars;
  const includeOnboarding = Boolean(input.includeOnboarding);
  const currentWs = detectWorkspace({
    workspacePaths: input.workspacePaths,
    cwd: input.cwd,
  });

  const rawPreferences = readPreferences(dataDir);
  const rawProjects = readProjects(dataDir);
  const allTopics = listTopics(dataDir).topics;

  const prefLines = formatPreferenceRoadmapLines(rawPreferences, {
    maxSummaryLen: 120,
    maxChars: 950,
  });
  const projLines = formatProjectRoadmapLines(rawProjects, currentWs.name, {
    maxSummaryLen: 95,
    maxChars: 1100,
  });
  const topicLines = formatTopicRoadmapLines(dataDir, {
    limit: budgets.topicLimit,
    maxChars: budgets.topicMaxChars,
    topics: allTopics,
  });
  const activeMemories = getActiveMemories(dataDir);
  const sessions = readSessions(dataDir).filter(
    (s) => s.conversationId && s.conversationId !== input.conversationId
  );

  if (
    !includeOnboarding &&
    !prefLines &&
    !projLines &&
    !topicLines &&
    activeMemories.length === 0 &&
    sessions.length === 0
  ) {
    return '';
  }

  const header = [
    `[AGY-Memory 跨工作区轻量记忆 | 当前工作区：${currentWs.name}]`,
    '边界提醒：以下带 [其他工作区] 的项目路标、跨区主题、经验与会话索引仅作参考，切勿当作当前工作区的代码事实或擅自改动其他工作区文件。需要项目细节、主题正文或历史原话时请调用 `memory_recall` / `memory_topic`。',
  ].join('\n');

  const sections = [header];
  let used = header.length;

  const tryAppendSection = (title, body, minReserve = 120) => {
    if (!body) return;
    const remain = maxChars - used - 2;
    if (remain < minReserve) return;
    const block = `### ${title}\n${body}`;
    const clipped = clipBlockSafe(redactText(block), remain);
    if (clipped) {
      sections.push(clipped);
      used += clipped.length + 2;
    }
  };

  if (includeOnboarding) {
    tryAppendSection('首次启用引导（仅提示一次）', buildOnboardingNotice({ pluginsDir: input.pluginsDir }), 100);
  }

  if (prefLines) {
    tryAppendSection('长期协作偏好（摘要索引，详文按需 memory_recall）', prefLines, 80);
  }

  if (projLines) {
    tryAppendSection('跨工作区项目地图（路标索引，详情按需 memory_recall）', projLines, 100);
  }

  if (topicLines) {
    tryAppendSection(
      '跨区主题路标（无结论索引，[[双链]] 详情按需 memory_topic / memory_recall；带来源标注仅作跨区参考）',
      topicLines,
      90
    );
  }

  if (activeMemories.length > 0) {
    const memText = formatMemoryDigestLines(activeMemories, currentWs.name, {
      totalLimit: 8,
      sameLimit: 4,
      otherLimit: 4,
      maxPerOtherWs: 2,
      maxSummaryLen: 100,
    });
    tryAppendSection('近期高价值经验与决定', memText, 100);
  }

  if (sessions.length > 0) {
    // 若已启用主题路标，将底部会话索引收敛为 3 条×70 字以让出预算
    const sessLimit = topicLines ? 3 : 5;
    const sessClipLen = topicLines ? 70 : 120;
    const sessLines = sessions.slice(0, sessLimit).map((s) => {
      const dateStr = formatShortDate(s.updatedAt);
      const wsTag = s.workspace === currentWs.name ? `本区:${s.workspace}` : `其他工作区:${s.workspace}`;
      const rawSnippet = s.lastUserInput ? clipSafe(s.lastUserInput, sessClipLen) : '';
      const snippet = rawSnippet ? ` — ${rawSnippet}` : '';
      return `- [${dateStr}][${wsTag}] id:${s.conversationId.slice(0, 8)} (${s.turns || 1}轮)${snippet}`;
    });
    tryAppendSection('最近跨工作区会话索引', sessLines.join('\n'), 80);
  }

  const baseText = sliceUnits(sections.join('\n\n'), maxChars);
  if (input.includeAuditReminder === true && !includeOnboarding && baseText) {
    const stateObj = input.state ?? readState(dataDir);
    const compactPreview = renderCompactReinjectFromLoaded({
      currentWsName: currentWorkspaceNameSafe(currentWs),
      budgets,
      rawPreferences,
      rawProjects,
      topics: allTopics,
      activeMemories,
    });
    const sectionOverflows = detectSectionOverflows({
      prefLines,
      projLines,
      topicLines,
      totalTopicCount: allTopics.length,
    });
    let pendingDreamProposalCount = 0;
    try {
      const propPath = path.join(dataDir, 'dream-proposals.json');
      const pst = fs.lstatSync(propPath, { throwIfNoEntry: false });
      if (pst && pst.isFile() && !pst.isSymbolicLink() && pst.size <= 4 * 1024 * 1024) {
        const parsedProp = JSON.parse(fs.readFileSync(propPath, 'utf8'));
        if (Array.isArray(parsedProp?.proposals)) {
          pendingDreamProposalCount = parsedProp.proposals.filter((p) => p?.status === 'pending').length;
        }
      }
    } catch {
      pendingDreamProposalCount = 0;
    }
    const reminder = evaluateAuditReminder({
      injectedChars: baseText.length,
      maxChars,
      hasTruncation: baseText.includes('...（已截断）'),
      compactChars: compactPreview.length,
      compactMaxChars: budgets.compactMaxChars,
      compactHasTruncation: compactPreview.includes('...（已截断）'),
      sectionOverflows,
      activeMemories,
      state: stateObj,
      pendingDreamProposalCount,
      now: input.now,
    });
    if (reminder.shouldRemind && reminder.line) {
      if (baseText.length + 2 + reminder.line.length <= maxChars) {
        return `${baseText}\n\n${reminder.line}`;
      }
      const bodyBudget = Math.max(0, maxChars - reminder.line.length - 2);
      if (bodyBudget >= 80) {
        const clippedBody = clipBlockSafe(baseText, bodyBudget);
        if (clippedBody) {
          return sliceUnits(`${clippedBody}\n\n${reminder.line}`, maxChars);
        }
      }
    }
  }
  return baseText;
}

function renderCompactReinjectFromLoaded({
  currentWsName,
  budgets,
  rawPreferences,
  rawProjects,
  topics,
  activeMemories,
}) {
  const maxChars = budgets.compactMaxChars;
  const prefLines = formatPreferenceRoadmapLines(rawPreferences, {
    maxSummaryLen: 90,
    maxChars: 550,
  });
  const projLines = formatProjectRoadmapLines(rawProjects, currentWsName, {
    maxSummaryLen: 75,
    maxChars: 600,
  });
  const topicLines = formatTopicRoadmapLines(undefined, {
    limit: budgets.compactTopicLimit,
    maxChars: budgets.compactTopicMaxChars,
    topics,
  });

  if (!prefLines && !projLines && !topicLines && activeMemories.length === 0) {
    return '';
  }

  const header = [
    `[AGY-Memory 压缩后记忆重注 | 当前工作区：${currentWsName}]`,
    '会话刚经历上下文压缩，以下为你重新锚定核心偏好、项目/主题路标与近期要点；带 [其他工作区] 仅作参考，切勿当作当前工作区事实，如需细节请调用 `memory_recall`。',
  ].join('\n');

  const sections = [header];
  let used = header.length;

  const tryAppendSection = (title, body, minReserve = 80) => {
    if (!body) return;
    const remain = maxChars - used - 2;
    if (remain < minReserve) return;
    const block = `### ${title}\n${body}`;
    const clipped = clipBlockSafe(redactText(block), remain);
    if (clipped) {
      sections.push(clipped);
      used += clipped.length + 2;
    }
  };

  if (prefLines) {
    tryAppendSection('长期协作偏好（摘要）', prefLines, 80);
  }

  if (projLines) {
    tryAppendSection('跨工作区项目地图（路标）', projLines, 80);
  }

  if (topicLines) {
    tryAppendSection('跨区主题路标（无结论索引）', topicLines, 70);
  }

  if (activeMemories.length > 0) {
    const memText = formatMemoryDigestLines(activeMemories, currentWsName, {
      totalLimit: 6,
      sameLimit: 3,
      otherLimit: 3,
      maxPerOtherWs: 2,
      maxSummaryLen: 90,
    });
    tryAppendSection('近期高价值经验与决定', memText, 80);
  }

  return sliceUnits(sections.join('\n\n'), maxChars);
}

/**
 * 生成 /compact 上下文压缩后的更薄重注文本（默认 ≤ 2600 字符，不含引导与冗长会话表）。
 * @param {string} [dataDir]
 * @param {{ conversationId?: string, workspacePaths?: string[], cwd?: string, maxChars?: number }} [input]
 * @returns {string}
 */
export function buildCompactReinjectContext(dataDir = getDataDir(), input = {}) {
  ensureStore(dataDir);
  const budgets = resolveInjectBudgets(dataDir, { compactMaxChars: input.maxChars });
  const currentWs = detectWorkspace({
    workspacePaths: input.workspacePaths,
    cwd: input.cwd,
  });

  return renderCompactReinjectFromLoaded({
    currentWsName: currentWorkspaceNameSafe(currentWs),
    budgets,
    rawPreferences: readPreferences(dataDir),
    rawProjects: readProjects(dataDir),
    topics: listTopics(dataDir).topics,
    activeMemories: getActiveMemories(dataDir),
  });
}

function currentWorkspaceNameSafe(ws) {
  return ws?.name || 'global';
}