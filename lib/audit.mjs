import path from 'node:path';
import { buildSessionStartContext } from './inject.mjs';
import {
  ensureStore,
  getActiveMemories,
  getDataDir,
  parseProjects,
  readJsonlWithStats,
  readPreferences,
  readProjects,
  stripTemplateNoise,
} from './store.mjs';
import { formatShortDate } from './workspace.mjs';

/**
 * 为相似度比对抽取轻量词元集合（英文/数字词 + 中文 2-gram + tags）。
 * @param {object} mem
 * @returns {Set<string>}
 */
function buildTokenSet(mem) {
  const tokens = new Set();
  const text = [mem.summary, mem.detail].filter(Boolean).join(' ').toLowerCase();

  for (const m of text.matchAll(/[a-z0-9_.-]{2,}/g)) {
    tokens.add(m[0]);
  }
  for (const m of text.matchAll(/[\u4e00-\u9fff]+/g)) {
    const seg = m[0];
    if (seg.length === 1) {
      tokens.add(seg);
    } else {
      for (let i = 0; i < seg.length - 1; i++) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }
  if (Array.isArray(mem.tags)) {
    for (const tag of mem.tags) {
      const clean = String(tag || '').trim().toLowerCase();
      if (clean) tokens.add(`#${clean}`);
    }
  }
  return tokens;
}

/**
 * 计算两个集合的 Jaccard 相似度。
 * @param {Set<string>} a
 * @param {Set<string>} b
 * @returns {number}
 */
function jaccardSimilarity(a, b) {
  if (a.size === 0 || b.size === 0) return 0;
  let inter = 0;
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  for (const t of small) {
    if (large.has(t)) inter += 1;
  }
  const union = a.size + b.size - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * 解析项目更新时间字符串。
 * @param {string} rawDate
 * @returns {number}
 */
function parseUpdatedTime(rawDate) {
  if (!rawDate) return NaN;
  const normalized = String(rawDate).trim().replace(' ', 'T');
  return Date.parse(normalized);
}

/**
 * 对跨工作区记忆账本执行零 LLM 确定性体检（严格只读，不修改任何文件）。
 * @param {string} [dataDir]
 * @param {{ workspace?: string, staleDays?: number, maxChainLength?: number, now?: Date|string|number }} [opts]
 * @returns {{ summary: object, markdown: string }}
 */
export function auditMemories(dataDir = getDataDir(), opts = {}) {
  ensureStore(dataDir);
  const workspaceFilter = String(opts.workspace || '').trim();
  const staleDays = Number(opts.staleDays) > 0 ? Number(opts.staleDays) : 30;
  const maxChainLength = Number(opts.maxChainLength) >= 2 ? Number(opts.maxChainLength) : 3;
  const nowDate = opts.now ? new Date(opts.now) : new Date();
  const nowMs = Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now();

  const memStats = readJsonlWithStats(path.join(dataDir, 'memories.jsonl'));
  const sessStats = readJsonlWithStats(path.join(dataDir, 'sessions.jsonl'));
  const allRows = memStats.rows;

  const byId = new Map();
  const supersededIds = new Set();
  const childrenByOldId = new Map();
  let forgottenCount = 0;

  for (const row of allRows) {
    if (row.id) byId.set(row.id, row);
    if (row.forgotten) {
      forgottenCount += 1;
    } else if (row.supersedes) {
      supersededIds.add(row.supersedes);
      const list = childrenByOldId.get(row.supersedes) || [];
      list.push(row);
      childrenByOldId.set(row.supersedes, list);
    }
  }

  let activeMemories = getActiveMemories(dataDir);
  if (workspaceFilter) {
    activeMemories = activeMemories.filter(
      (m) => (m.workspace || '').toLowerCase() === workspaceFilter.toLowerCase()
    );
  }
  const supersededActiveCount = allRows.filter((r) => !r.forgotten && supersededIds.has(r.id)).length;

  const rawPref = stripTemplateNoise(readPreferences(dataDir));
  const prefCount = rawPref
    ? rawPref.split(/\r?\n/).filter((l) => l.trim().startsWith('- ')).length
    : 0;

  const rawProjects = readProjects(dataDir);
  let projects = parseProjects(rawProjects);
  if (workspaceFilter) {
    projects = projects.filter((p) => p.workspace.toLowerCase() === workspaceFilter.toLowerCase());
  }

  // 1. 开场注入预算体检
  const injectedPreview = buildSessionStartContext(dataDir, {
    workspacePaths: workspaceFilter ? [workspaceFilter] : [],
    maxChars: 3200,
  });
  const injectedChars = injectedPreview.length;
  const injectedPct = Math.round((injectedChars / 3200) * 100);
  const hasTruncation = injectedPreview.includes('...（已截断）');
  const longMemSummaries = activeMemories.filter((m) => (m.summary || '').length > 110);
  const longProjectDetails = projects.filter((p) => (p.detail || '').length > 220);

  // 2. 陈旧项目检查
  const staleProjects = [];
  for (const p of projects) {
    const ms = parseUpdatedTime(p.updatedAt);
    if (!Number.isFinite(ms)) {
      staleProjects.push({ workspace: p.workspace, updatedAt: '缺失/未知', ageDays: null });
    } else {
      const ageDays = Math.floor((nowMs - ms) / 86400000);
      if (ageDays >= staleDays) {
        staleProjects.push({ workspace: p.workspace, updatedAt: p.updatedAt, ageDays });
      }
    }
  }

  // 3. 高相似重复记忆候选
  const tokenMap = new Map(activeMemories.map((m) => [m.id, buildTokenSet(m)]));
  const duplicatePairs = [];
  for (let i = 0; i < activeMemories.length; i++) {
    for (let j = i + 1; j < activeMemories.length; j++) {
      const a = activeMemories[i];
      const b = activeMemories[j];
      if (a.supersedes === b.id || b.supersedes === a.id) continue;
      const sameWs = (a.workspace || '') === (b.workspace || '');
      const threshold = sameWs ? 0.42 : 0.55;
      const sim = jaccardSimilarity(tokenMap.get(a.id), tokenMap.get(b.id));
      if (sim >= threshold) {
        duplicatePairs.push({
          a,
          b,
          similarity: Math.round(sim * 100),
        });
      }
    }
  }
  duplicatePairs.sort((x, y) => y.similarity - x.similarity);
  const topDuplicates = duplicatePairs.slice(0, 8);

  // 4. supersedes 链健康检查
  const danglingSupersedes = [];
  const forkConflicts = [];
  const longChains = [];

  for (const row of allRows) {
    if (row.supersedes && !byId.has(row.supersedes)) {
      danglingSupersedes.push({ id: row.id, target: row.supersedes });
    }
  }
  for (const [oldId, children] of childrenByOldId.entries()) {
    if (children.length >= 2) {
      forkConflicts.push({ oldId, newIds: children.map((c) => c.id) });
    }
  }
  for (const m of activeMemories) {
    if (!m.supersedes) continue;
    const chain = [m.id];
    const visited = new Set([m.id]);
    let cur = m;
    while (cur && cur.supersedes && byId.has(cur.supersedes) && !visited.has(cur.supersedes)) {
      visited.add(cur.supersedes);
      chain.push(cur.supersedes);
      cur = byId.get(cur.supersedes);
    }
    if (chain.length >= maxChainLength) {
      longChains.push(chain);
    }
  }

  // 组装只读体检报告
  const lines = [];
  const scopeLabel = workspaceFilter ? `工作区:${workspaceFilter}` : '全工作区';
  lines.push(`### AGY-Memory 零 LLM 清醒梦体检（${scopeLabel}）`);
  lines.push('');
  lines.push('#### 1. 账本总览');
  lines.push(
    `- 长期记忆：活跃 **${activeMemories.length}** 条 ｜ 已被替代 **${supersededActiveCount}** 条 ｜ 已遗忘 **${forgottenCount}** 条`
  );
  lines.push(
    `- 项目地图：**${projects.length}** 个工作区 ｜ 长期偏好：**${prefCount}** 条 ｜ 会话索引：**${sessStats.rows.length}** 条`
  );
  if (memStats.badLines > 0 || sessStats.badLines > 0) {
    lines.push(
      `- ⚠️ **损坏行告警**：\`memories.jsonl\` 跳过 **${memStats.badLines}** 行，\`sessions.jsonl\` 跳过 **${sessStats.badLines}** 行`
    );
  }

  lines.push('');
  lines.push('#### 2. 开场注入预算与截断风险');
  lines.push(
    `- \`SessionStart\` 实测占用：**${injectedChars} / 3200** 字符（${injectedPct}%）｜ 截断标记：${hasTruncation ? '⚠️ 存在截断' : '无截断'}`
  );
  if (longMemSummaries.length > 0) {
    lines.push(
      `- 偏长记忆摘要（>110 字，建议精简）：${longMemSummaries
        .slice(0, 5)
        .map((m) => `\`${m.id}\`(${m.summary.length}字)`)
        .join('、')}`
    );
  }
  if (longProjectDetails.length > 0) {
    lines.push(
      `- \`projects.md\` 细节偏长（>220 字，建议把细节沉入 \`memories.jsonl\`）：${longProjectDetails
        .map((p) => `[${p.workspace}](${p.detail.length}字)`)
        .join('、')}`
    );
  }

  lines.push('');
  lines.push(`#### 3. 陈旧项目地图（阈值 ≥ ${staleDays} 天）`);
  if (staleProjects.length === 0) {
    lines.push('- 全部项目地图均在活跃周期内。');
  } else {
    for (const sp of staleProjects) {
      const ageStr = sp.ageDays === null ? '时间未知' : `已 ${sp.ageDays} 天未更新`;
      lines.push(`- \`[${sp.workspace}]\` 最后更新：${sp.updatedAt}（${ageStr}）`);
    }
  }

  lines.push('');
  lines.push('#### 4. 高相似重复记忆候选');
  if (topDuplicates.length === 0) {
    lines.push('- 未发现高度重复的活跃记忆条目。');
  } else {
    for (const pair of topDuplicates) {
      lines.push(
        `- 相似度 **${pair.similarity}%**：\`${pair.a.id}\` [${pair.a.workspace}]（${pair.a.summary}） ↔ \`${pair.b.id}\` [${pair.b.workspace}]（${pair.b.summary}）`
      );
    }
  }

  lines.push('');
  lines.push(`#### 5. supersedes 更正链健康度（深度告警 ≥ ${maxChainLength}）`);
  if (danglingSupersedes.length === 0 && forkConflicts.length === 0 && longChains.length === 0) {
    lines.push('- 更正链结构健康，无悬空引用、无分叉冲突、无过深链条。');
  } else {
    for (const d of danglingSupersedes) {
      lines.push(`- ⚠️ 悬空引用：\`${d.id}\` 指向不存在的旧 ID \`${d.target}\``);
    }
    for (const f of forkConflicts) {
      lines.push(`- ⚠️ 分叉冲突：旧条目 \`${f.oldId}\` 同时被多条活跃记忆替代（${f.newIds.join(', ')}）`);
    }
    for (const ch of longChains) {
      lines.push(`- 📏 偏长更正链（${ch.length} 层）：${ch.join(' → ')}`);
    }
  }

  const tips = [];
  if (hasTruncation || longProjectDetails.length > 0) {
    tips.push('开场存在偏长内容或截断风险，可将冗余项目细节转为 `memory_remember(kind="memory")` 后刷新项目路标。');
  }
  if (topDuplicates.length > 0) {
    tips.push(`发现 ${topDuplicates.length} 组高相似记忆，可用 \`memory_remember(supersedes=...)\` 合并或用 \`memory_forget\` 隐藏旧条。`);
  }
  if (staleProjects.length > 0) {
    tips.push(`有 ${staleProjects.length} 个项目超过 ${staleDays} 天未更新，确认已归档可精简描述。`);
  }
  if (danglingSupersedes.length > 0 || forkConflicts.length > 0) {
    tips.push('存在异常 `supersedes` 引用或分叉，建议核对后用 `memory_forget` 清理多余分支。');
  }

  lines.push('');
  lines.push('#### 6. 1 分钟清醒梦整理建议');
  if (tips.length === 0) {
    lines.push('- 账本整体清爽健康，当前无需手工清理。');
  } else {
    for (const tip of tips) {
      lines.push(`- ${tip}`);
    }
  }

  return {
    summary: {
      activeCount: activeMemories.length,
      supersededCount: supersededActiveCount,
      forgottenCount,
      projectCount: projects.length,
      prefCount,
      sessionCount: sessStats.rows.length,
      badLines: memStats.badLines + sessStats.badLines,
      injectedChars,
      hasTruncation,
      staleCount: staleProjects.length,
      duplicateCount: topDuplicates.length,
      danglingCount: danglingSupersedes.length,
      forkCount: forkConflicts.length,
      longChainCount: longChains.length,
      auditedAt: formatShortDate(nowDate),
    },
    markdown: lines.join('\n'),
  };
}
