import path from 'node:path';
import {
  buildCompactReinjectContext,
  buildSessionStartContext,
  detectSectionOverflows,
  formatPreferenceRoadmapLines,
  formatProjectRoadmapLines,
  formatTopicRoadmapLines,
  MAX_SAFE_COMPACT_CHARS,
  resolveInjectBudgets,
} from './inject.mjs';
import {
  ensureStore,
  getActiveMemories,
  getDataDir,
  parseProjects,
  readAllMemoriesWithStats,
  readJsonlWithStats,
  readPreferences,
  readProjects,
  stripTemplateNoise,
} from './store.mjs';
import { tokenizeText, trySlugifyTopicName } from './text.mjs';
import { listTopics } from './topics.mjs';
import { formatShortDate } from './workspace.mjs';

export const MAX_PROJECT_DETAIL_CHARS = 350;

export const HEALTH_STATUS = Object.freeze({
  OK: 'OK',
  WARN: 'WARN',
  ERROR: 'ERROR',
  PENDING: 'PENDING',
  UNKNOWN: 'UNKNOWN',
});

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

function compareBranchCandidateDesc(a, b) {
  const ta = Date.parse(a.ts || '') || 0;
  const tb = Date.parse(b.ts || '') || 0;
  if (tb !== ta) return tb - ta;
  if (b._idx !== a._idx) return b._idx - a._idx;
  return String(b.id || '').localeCompare(String(a.id || ''));
}

/**
 * 纯内存只读计算 supersedes 更正链分叉冲突，并为每个直接子分支一路追踪至最新头节点。
 * - 严格 visited 防环（预置 baselineId 与当前子节点），遇二次分叉时按最新时间挑选主头并标明 hasSubFork: true。
 * - 保留 oldId / newIds 兼容字段，同时补齐 baselineId / baselineSummary / baselineForgotten / status / branches。
 * @param {Array<object>} allRows
 * @returns {Array<{
 *   oldId: string,
 *   newIds: string[],
 *   baselineId: string,
 *   baselineSummary: string,
 *   baselineForgotten: boolean,
 *   status: 'unresolved',
 *   branches: Array<{
 *     directChildId: string,
 *     headId: string,
 *     headSummary: string,
 *     depth: number,
 *     path: string[],
 *     hasSubFork: boolean
 *   }>
 * }>}
 */
export function detectForkConflictsFromRows(allRows) {
  const rows = Array.isArray(allRows) ? allRows : [];
  const byId = new Map();
  const childrenByOldId = new Map();
  const seenChildByOldId = new Map();

  for (let idx = 0; idx < rows.length; idx++) {
    const row = rows[idx];
    if (!row || typeof row !== 'object') continue;
    if (typeof row.id === 'string' && row.id) {
      const prev = byId.get(row.id);
      if (!prev || (prev.forgotten && !row.forgotten)) {
        byId.set(row.id, row);
      }
    }
    if (!row.forgotten && typeof row.supersedes === 'string' && row.supersedes && typeof row.id === 'string' && row.id) {
      let seen = seenChildByOldId.get(row.supersedes);
      if (!seen) {
        seen = new Set();
        seenChildByOldId.set(row.supersedes, seen);
      }
      if (!seen.has(row.id)) {
        seen.add(row.id);
        const list = childrenByOldId.get(row.supersedes) || [];
        list.push({ ...row, _idx: idx });
        childrenByOldId.set(row.supersedes, list);
      }
    }
  }

  const forkConflicts = [];
  for (const [oldId, directChildren] of childrenByOldId.entries()) {
    if (directChildren.length < 2) continue;
    const baselineRow = byId.get(oldId);
    const branches = directChildren.map((child) => {
      const visited = new Set([oldId, child.id]);
      const branchPath = [child.id];
      let cur = child;
      let hasSubFork = false;
      while (true) {
        const nextCandidates = (childrenByOldId.get(cur.id) || []).filter((c) => !visited.has(c.id));
        if (nextCandidates.length === 0) break;
        if (nextCandidates.length >= 2) {
          hasSubFork = true;
          nextCandidates.sort(compareBranchCandidateDesc);
        }
        const next = nextCandidates[0];
        visited.add(next.id);
        branchPath.push(next.id);
        cur = next;
      }
      return {
        directChildId: child.id,
        headId: cur.id,
        headSummary: cur.summary || '',
        depth: branchPath.length,
        path: branchPath,
        hasSubFork,
      };
    });

    forkConflicts.push({
      oldId,
      newIds: directChildren.map((c) => c.id),
      baselineId: oldId,
      baselineSummary: baselineRow?.summary || '（记录缺失）',
      baselineForgotten: Boolean(baselineRow?.forgotten),
      status: 'unresolved',
      branches,
    });
  }

  return forkConflicts;
}

/**
 * 严格只读扫描账本中的 supersedes 更正链分叉冲突与各分支最新头节点（不修改任何文件）。
 * @param {string} [dataDir]
 */
export function detectForkConflicts(dataDir = getDataDir()) {
  const { rows } = readAllMemoriesWithStats(dataDir);
  return detectForkConflictsFromRows(rows);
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
  const maxChainLength = Number(opts.maxChainLength) >= 2 ? Number(opts.maxChainLength) : 5;
  const nowDate = opts.now ? new Date(opts.now) : new Date();
  const nowMs = Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now();

  const memStats = readAllMemoriesWithStats(dataDir);
  const sessStats = readJsonlWithStats(path.join(dataDir, 'sessions.jsonl'));
  const allRows = memStats.rows;

  const byId = new Map();
  const supersededIds = new Set();
  let forgottenCount = 0;

  for (const row of allRows) {
    if (row.id) byId.set(row.id, row);
    if (row.forgotten) {
      forgottenCount += 1;
    } else if (row.supersedes) {
      supersededIds.add(row.supersedes);
    }
  }

  let activeMemories = getActiveMemories(dataDir);
  if (workspaceFilter) {
    activeMemories = activeMemories.filter(
      (m) => (m.workspace || '').toLowerCase() === workspaceFilter.toLowerCase()
    );
  }
  const supersededActiveCount = allRows.filter((r) => !r.forgotten && supersededIds.has(r.id)).length;

  const rawPrefFull = readPreferences(dataDir);
  const rawPref = stripTemplateNoise(rawPrefFull);
  const prefCount = rawPref
    ? rawPref.split(/\r?\n/).filter((l) => l.trim().startsWith('- ')).length
    : 0;

  const rawProjects = readProjects(dataDir);
  let projects = parseProjects(rawProjects);
  if (workspaceFilter) {
    projects = projects.filter((p) => p.workspace.toLowerCase() === workspaceFilter.toLowerCase());
  }

  // 1. 开场与压缩重注预算体检（读取可选 config.json）
  const budgets = resolveInjectBudgets(dataDir);
  const injectedPreview = buildSessionStartContext(dataDir, {
    workspacePaths: workspaceFilter ? [workspaceFilter] : [],
    maxChars: budgets.sessionMaxChars,
  });
  const injectedChars = injectedPreview.length;
  const injectedPct = Math.round((injectedChars / budgets.sessionMaxChars) * 100);
  const hasTruncation = injectedPreview.includes('...（已截断）');
  const compactPreview = buildCompactReinjectContext(dataDir, {
    workspacePaths: workspaceFilter ? [workspaceFilter] : [],
    maxChars: budgets.compactMaxChars,
  });
  const compactChars = compactPreview.length;
  const compactPct = Math.round((compactChars / budgets.compactMaxChars) * 100);
  const compactHasTruncation = compactPreview.includes('...（已截断）');
  const longMemSummaries = activeMemories.filter((m) => (m.summary || '').length > 110);
  const longProjectDetails = projects.filter((p) => (p.detail || '').length > MAX_PROJECT_DETAIL_CHARS);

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

  // 3. 高相似重复记忆候选（仅对比最近 300 条，防千条账本 O(n²) 卡顿）
  const recentForDup = activeMemories.slice(0, 300);
  const tokenMap = new Map(
    recentForDup.map((m) => [m.id, tokenizeText([m.summary, m.detail].filter(Boolean).join(' '), m.tags || [])])
  );
  const duplicatePairs = [];
  for (let i = 0; i < recentForDup.length; i++) {
    for (let j = i + 1; j < recentForDup.length; j++) {
      const a = recentForDup[i];
      const b = recentForDup[j];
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
  const forkConflicts = detectForkConflictsFromRows(allRows);
  const longChains = [];

  for (const row of allRows) {
    if (row.supersedes && !byId.has(row.supersedes)) {
      danglingSupersedes.push({ id: row.id, target: row.supersedes });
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

  // 5. 跨区主题与 [[双链]] 健康度检查
  const topicIndex = listTopics(dataDir);
  const allTopics = topicIndex.topics;
  const activeMemTagSlugs = new Set();
  for (const m of getActiveMemories(dataDir)) {
    if (!Array.isArray(m.tags)) continue;
    for (const tag of m.tags) {
      const ts = trySlugifyTopicName(tag);
      if (ts) activeMemTagSlugs.add(ts);
    }
  }

  let totalTopicLinks = 0;
  const brokenLinks = [];
  const orphanTopics = [];
  const oversizedTopics = [];
  const parseErrorTopics = [];
  const missingSourceTopics = [];

  for (const t of allTopics) {
    totalTopicLinks += t.outLinks.length;
    for (const l of t.outLinks) {
      if (!topicIndex.bySlug.has(l.slug) && !topicIndex.aliasMap.has(l.slug)) {
        brokenLinks.push({ fromSlug: t.slug, fromTitle: t.title, targetRaw: l.raw, targetSlug: l.slug });
      }
    }
    const selfSlugs = [t.slug, t.titleSlug, ...t.aliasSlugs];
    const referencedByMemory = selfSlugs.some((s) => activeMemTagSlugs.has(s));
    if (t.inLinks.length === 0 && !t.pin && !referencedByMemory) {
      orphanTopics.push({ slug: t.slug, title: t.title });
    }
    if (t.body.length > 4000) {
      oversizedTopics.push({ slug: t.slug, title: t.title, length: t.body.length });
    }
    if (t.parseError) {
      parseErrorTopics.push({ slug: t.slug, title: t.title });
    }
    if (t.workspaces.length === 0 && !/来源[：:]/.test(t.body)) {
      missingSourceTopics.push({ slug: t.slug, title: t.title });
    }
  }
  const aliasConflicts = topicIndex.aliasConflicts;

  const prefLinesForCheck = formatPreferenceRoadmapLines(rawPrefFull, {
    maxSummaryLen: 120,
    maxChars: 950,
  });
  const projLinesForCheck = formatProjectRoadmapLines(rawProjects, workspaceFilter || '', {
    maxSummaryLen: 95,
    maxChars: 1100,
  });
  const topicLinesForCheck = formatTopicRoadmapLines(dataDir, {
    limit: budgets.topicLimit,
    maxChars: budgets.topicMaxChars,
  });
  const sectionOverflows = detectSectionOverflows({
    prefLines: prefLinesForCheck,
    projLines: projLinesForCheck,
    topicLines: topicLinesForCheck,
    totalTopicCount: allTopics.length,
  });

  // 5.5 活跃记忆标签大小写分裂检测
  const tagVariantMap = new Map();
  for (const m of activeMemories) {
    if (!Array.isArray(m.tags)) continue;
    for (const rawTag of m.tags) {
      const clean = String(rawTag || '').trim();
      if (!clean) continue;
      const lower = clean.toLowerCase();
      if (!tagVariantMap.has(lower)) tagVariantMap.set(lower, new Set());
      tagVariantMap.get(lower).add(clean);
    }
  }
  const caseConflictTags = [];
  for (const [lower, variants] of tagVariantMap.entries()) {
    if (variants.size > 1) {
      caseConflictTags.push({ normalized: lower, variants: [...variants].sort() });
    }
  }
  caseConflictTags.sort((a, b) => a.normalized.localeCompare(b.normalized));

  // 6. 五维只读确定性健康探针（严格 readOnly: true, userDataModified: false）
  const totalBadLines = memStats.badLines + sessStats.badLines;
  const orphanTombstoneCount = memStats.orphanTombstoneCount || 0;
  const tombstoneCount = memStats.tombstoneCount || 0;

  const storageIssues = [];
  if (totalBadLines > 0) storageIssues.push(`损坏行 ${totalBadLines} 处`);
  if (parseErrorTopics.length > 0) storageIssues.push(`Frontmatter 异常 ${parseErrorTopics.length} 篇`);

  const budgetIssues = [];
  if (hasTruncation) budgetIssues.push('开场注入截断');
  else if (injectedPct >= 85) budgetIssues.push(`开场水位 ${injectedPct}%`);
  if (compactHasTruncation) budgetIssues.push('/compact 截断');
  else if (compactPct >= 85) budgetIssues.push(`/compact 水位 ${compactPct}%`);
  if (sectionOverflows.length > 0) budgetIssues.push(`子板块省略 ${sectionOverflows.length} 项`);

  const lineageIssues = [];
  if (danglingSupersedes.length > 0) lineageIssues.push(`悬空引用 ${danglingSupersedes.length}`);
  if (forkConflicts.length > 0) lineageIssues.push(`分叉冲突 ${forkConflicts.length}`);
  if (longChains.length > 0) lineageIssues.push(`偏长链条 ${longChains.length}`);
  if (topDuplicates.length > 0) lineageIssues.push(`高相似重复 ${topDuplicates.length} 组`);

  const topicIssues = [];
  if (brokenLinks.length > 0) topicIssues.push(`断链 ${brokenLinks.length}`);
  if (orphanTopics.length > 0) topicIssues.push(`孤儿页 ${orphanTopics.length}`);
  if (oversizedTopics.length > 0) topicIssues.push(`超大页 ${oversizedTopics.length}`);
  if (aliasConflicts.length > 0) topicIssues.push(`别名冲突 ${aliasConflicts.length}`);
  if (missingSourceTopics.length > 0) topicIssues.push(`缺来源 ${missingSourceTopics.length}`);

  const healthProbes = [
    {
      id: 'storage',
      label: '账本存储完整性',
      status: storageIssues.length > 0 ? HEALTH_STATUS.WARN : HEALTH_STATUS.OK,
      detail: storageIssues.length > 0
        ? storageIssues.join('，')
        : `分片 ${memStats.shardCount} 个、会话 ${sessStats.rows.length} 条，无损坏行`,
    },
    {
      id: 'budget',
      label: '注入预算水位',
      status: budgetIssues.length > 0 ? HEALTH_STATUS.WARN : HEALTH_STATUS.OK,
      detail: budgetIssues.length > 0
        ? budgetIssues.join('，')
        : `开场 ${injectedPct}% / /compact ${compactPct}%，余量充足`,
    },
    {
      id: 'tombstones',
      label: '遗忘墓碑防线',
      status: orphanTombstoneCount > 0 ? HEALTH_STATUS.WARN : HEALTH_STATUS.OK,
      detail: orphanTombstoneCount > 0
        ? `发现 ${orphanTombstoneCount} 条悬空遗忘墓碑事件（活跃防复活指纹 ${tombstoneCount} 条）`
        : `防复活墓碑就绪（已遗忘 ${forgottenCount} 条｜拦截指纹 ${tombstoneCount} 条）`,
    },
    {
      id: 'lineage',
      label: '更正链与去重',
      status: lineageIssues.length > 0 ? HEALTH_STATUS.WARN : HEALTH_STATUS.OK,
      detail: lineageIssues.length > 0
        ? lineageIssues.join('，')
        : 'supersedes 更正链与记忆去重状态健康',
    },
    {
      id: 'topics',
      label: '跨区主题双链',
      status: allTopics.length === 0
        ? HEALTH_STATUS.PENDING
        : topicIssues.length > 0
          ? HEALTH_STATUS.WARN
          : HEALTH_STATUS.OK,
      detail: allTopics.length === 0
        ? '暂无跨区主题页（待按需沉淀）'
        : topicIssues.length > 0
          ? topicIssues.join('，')
          : `${allTopics.length} 篇主题、${totalTopicLinks} 条双链全部连通`,
    },
  ];

  const probeCounts = { OK: 0, WARN: 0, ERROR: 0, PENDING: 0, UNKNOWN: 0 };
  for (const probe of healthProbes) {
    probeCounts[probe.status] = (probeCounts[probe.status] || 0) + 1;
  }
  const overallHealth = probeCounts.ERROR > 0
    ? HEALTH_STATUS.ERROR
    : probeCounts.WARN > 0
      ? HEALTH_STATUS.WARN
      : HEALTH_STATUS.OK;

  // 组装只读体检报告
  const lines = [];
  const scopeLabel = workspaceFilter ? `工作区:${workspaceFilter}` : '全工作区';
  lines.push(`### AGY-Memory 零 LLM 清醒梦体检（${scopeLabel}）`);
  lines.push('');
  lines.push(`#### 0. 五维只读健康探针（总评：${overallHealth}｜严格只读）`);
  for (const probe of healthProbes) {
    lines.push(`- [${probe.status}] ${probe.label}：${probe.detail}`);
  }
  lines.push('');
  lines.push('#### 1. 账本总览');
  lines.push(
    `- 长期记忆：活跃 **${activeMemories.length}** 条 ｜ 已被替代 **${supersededActiveCount}** 条 ｜ 已遗忘 **${forgottenCount}** 条`
  );
  lines.push(
    `- 项目地图：**${projects.length}** 个工作区 ｜ 跨区主题：**${allTopics.length}** 页 ｜ 长期偏好：**${prefCount}** 条 ｜ 会话索引：**${sessStats.rows.length}** 条`
  );
  if (memStats.badLines > 0 || sessStats.badLines > 0) {
    lines.push(
      `- ⚠️ **损坏行告警**：\`memories.jsonl\`（含设备分片）跳过 **${memStats.badLines}** 行，\`sessions.jsonl\` 跳过 **${sessStats.badLines}** 行`
    );
  }

  lines.push('');
  lines.push('#### 2. 开场注入预算与截断风险');
  lines.push(
    `- \`SessionStart\` 实测占用：**${injectedChars} / ${budgets.sessionMaxChars}** 字符（${injectedPct}%）｜ 截断标记：${hasTruncation ? '⚠️ 存在截断' : '无截断'}`
  );
  lines.push(
    `- \`/compact\` 重注实测占用：**${compactChars} / ${budgets.compactMaxChars}** 字符（${compactPct}%）｜ 截断标记：${compactHasTruncation ? '⚠️ 存在截断' : '无截断'}`
  );
  if (sectionOverflows.length > 0) {
    lines.push(
      `- 子板块路标溢出：${sectionOverflows
        .map((o) => `${o.label}(省略${o.omitted}条)`)
        .join('、')}（建议归档旧项或在 \`~/.agy-memory/config.json\` 适度放宽上限）`
    );
  }
  if (budgets.hasConfigOverride) {
    lines.push('- 预算配置：已生效 `~/.agy-memory/config.json` 自定义上限');
  }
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
      `- \`projects.md\` 细节偏长（>${MAX_PROJECT_DETAIL_CHARS} 字，建议把历史细节沉入 \`memories.jsonl\` 避免覆写丢失）：${longProjectDetails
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
      const baseSum = String(f.baselineSummary || '（记录缺失）').replace(/\s+/g, ' ').trim();
      const forgottenTag = f.baselineForgotten ? '（已遗忘）' : '';
      lines.push(
        `- ⚠️ 分叉冲突（状态：\`${f.status}\`｜未裁决）：旧条目 \`${f.oldId}\` 同时被多条活跃记忆替代（${f.newIds.join(', ')}）`
      );
      lines.push(
        `  - 最后无争议基线：\`${f.baselineId}\`「${baseSum}」${forgottenTag}（仅作参考，不会自动恢复执行）`
      );
      for (const [idx, br] of (f.branches || []).entries()) {
        const headSum = String(br.headSummary || '').replace(/\s+/g, ' ').trim();
        const subForkTag = br.hasSubFork ? '｜含二次分叉' : '';
        lines.push(
          `  - 分支 ${idx + 1}：当前最新头节点 \`${br.headId}\`${headSum ? `「${headSum}」` : ''}｜演进路径：${f.baselineId} → ${br.path.join(' → ')}（深度 ${br.depth}${subForkTag}）`
        );
      }
    }
    for (const ch of longChains) {
      lines.push(`- 📏 偏长更正链（${ch.length} 层）：${ch.join(' → ')}`);
    }
  }

  lines.push('');
  lines.push('#### 6. 跨区主题与 [[双链]] 健康度');
  if (allTopics.length === 0) {
    lines.push('- 暂无跨区主题页（可通过 `memory_topic` 沉淀跨工作区共性专题）。');
  } else if (
    brokenLinks.length === 0 &&
    orphanTopics.length === 0 &&
    oversizedTopics.length === 0 &&
    aliasConflicts.length === 0 &&
    parseErrorTopics.length === 0 &&
    missingSourceTopics.length === 0
  ) {
    lines.push(`- 全部 **${allTopics.length}** 个主题页与 **${totalTopicLinks}** 条双链健康，无断链、孤儿或冲突。`);
  } else {
    lines.push(`- 共扫描 **${allTopics.length}** 个主题页、**${totalTopicLinks}** 条 \`[[双链]]\`：`);
    for (const bl of brokenLinks) {
      lines.push(`- 🔗 断链：\`[[${bl.fromTitle}]]\` 引用了不存在的目标 \`[[${bl.targetRaw}]]\``);
    }
    for (const ot of orphanTopics) {
      lines.push(`- 🏝️ 孤儿页：\`[[${ot.title}]]\`（无入链、非 pin、且未被记忆 tag 引用）`);
    }
    for (const ov of oversizedTopics) {
      lines.push(`- 📦 超大页：\`[[${ov.title}]]\` 正文 ${ov.length} 字符（建议拆分 >4000 字主题）`);
    }
    for (const ac of aliasConflicts) {
      lines.push(`- ⚔️ 别名冲突：\`${ac.slug}\` 同时指向多个主题（${ac.topics.join(', ')}）`);
    }
    for (const pe of parseErrorTopics) {
      lines.push(`- ⚠️ Frontmatter 解析异常：\`${pe.slug}.md\`（建议核对 --- 分隔符与键值语法）`);
    }
    for (const ms of missingSourceTopics) {
      lines.push(`- 📝 缺来源标注：\`[[${ms.title}]]\` 未声明 \`workspaces\` 且正文未标 \`来源:\``);
    }
  }

  const tips = [];
  if (hasTruncation) {
    tips.push('开场注入已发生截断，建议精简摘要或在 `~/.agy-memory/config.json` 适度放宽 `sessionMaxChars`。');
  }
  if (longProjectDetails.length > 0) {
    tips.push(
      `部分项目地图细节超过 ${MAX_PROJECT_DETAIL_CHARS} 字（不影响开场预算，但覆写时易丢历史），可将过往变更沉入 \`memory_remember(kind="memory")\` 后精简项目备忘。`
    );
  }
  if (compactHasTruncation || compactPct >= 85) {
    tips.push(
      `\`/compact\` 压缩重注已占 ${compactPct}%${compactHasTruncation ? '且存在截断' : ''}，建议精简摘要或在 \`~/.agy-memory/config.json\` 调高 \`compactMaxChars\`（安全封顶 ${MAX_SAFE_COMPACT_CHARS}）。`
    );
  }
  if (sectionOverflows.length > 0) {
    tips.push(
      `子板块路标已出现省略（${sectionOverflows
        .map((o) => `${o.label}省略 ${o.omitted} 条`)
        .join('、')}），建议归档旧项或按需在 \`~/.agy-memory/config.json\` 放宽路标上限。`
    );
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
  if (caseConflictTags.length > 0) {
    tips.push(
      `发现 ${caseConflictTags.length} 组大小写冲突标签（如 ${caseConflictTags
        .slice(0, 3)
        .map((c) => c.variants.join('/'))
        .join('、')}），新写入已自动小写归一化，可按需归并存量分片标签。`
    );
  }
  if (brokenLinks.length > 0 || orphanTopics.length > 0 || aliasConflicts.length > 0 || missingSourceTopics.length > 0) {
    tips.push('主题页存在断链/孤儿/别名冲突或缺来源标注，可用 `memory_topic` 补齐关联与 `（来源:[工作区]）` 说明。');
  }

  lines.push('');
  lines.push('#### 7. 1 分钟清醒梦整理建议');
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
      shardCount: memStats.shardCount,
      projectCount: projects.length,
      prefCount,
      sessionCount: sessStats.rows.length,
      badLines: memStats.badLines + sessStats.badLines,
      injectedChars,
      maxChars: budgets.sessionMaxChars,
      hasTruncation,
      compactChars,
      compactMaxChars: budgets.compactMaxChars,
      compactHasTruncation,
      sectionOverflowCount: sectionOverflows.length,
      hasConfigOverride: budgets.hasConfigOverride,
      staleCount: staleProjects.length,
      duplicateCount: topDuplicates.length,
      danglingCount: danglingSupersedes.length,
      forkCount: forkConflicts.length,
      forkConflicts,
      longChainCount: longChains.length,
      topicCount: allTopics.length,
      totalTopicLinks,
      brokenLinkCount: brokenLinks.length,
      orphanTopicCount: orphanTopics.length,
      oversizedTopicCount: oversizedTopics.length,
      aliasConflictCount: aliasConflicts.length,
      parseErrorTopicCount: parseErrorTopics.length,
      missingSourceTopicCount: missingSourceTopics.length,
      tagCaseConflictCount: caseConflictTags.length,
      tombstoneCount,
      orphanTombstoneCount,
      overallHealth,
      probeCounts,
      readOnly: true,
      userDataModified: false,
      auditedAt: formatShortDate(nowDate),
    },
    details: {
      healthProbes,
      staleProjects,
      duplicates: topDuplicates.map((pair) => ({
        similarity: pair.similarity,
        a: { id: pair.a.id, workspace: pair.a.workspace, summary: pair.a.summary },
        b: { id: pair.b.id, workspace: pair.b.workspace, summary: pair.b.summary },
      })),
      danglingSupersedes,
      forkConflicts,
      longChains,
      brokenLinks,
      orphanTopics,
      oversizedTopics,
      aliasConflicts,
      parseErrorTopics,
      missingSourceTopics,
      caseConflictTags,
      longMemSummaries: longMemSummaries.slice(0, 8).map((m) => ({
        id: m.id,
        workspace: m.workspace,
        length: (m.summary || '').length,
        summary: m.summary || '',
      })),
      longProjectDetails: longProjectDetails.map((p) => ({
        workspace: p.workspace,
        length: (p.detail || '').length,
      })),
      sectionOverflows,
      tips,
    },
    markdown: lines.join('\n'),
  };
}
