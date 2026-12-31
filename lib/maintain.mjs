import fs from 'node:fs';
import path from 'node:path';
import { auditMemories } from './audit.mjs';
import { checkedPath, ordinaryFile } from './fs-safe.mjs';
import { compressOldWorksShards, DEFAULT_WORKS_KEEP_PLAIN_DAYS, MIN_WORKS_KEEP_PLAIN_DAYS } from './l3.mjs';
import { redactFields } from './redact.mjs';
import {
  atomicWriteFile,
  ensureStore,
  getDataDir,
  readJsonlWithStats,
  readLedgerConfig,
  readState,
  updateState,
  withFileLock,
  writeJsonl,
} from './store.mjs';
import { formatLocalISO } from './workspace.mjs';

export const DEFAULT_MAINTENANCE_CONFIG = Object.freeze({
  enabled: true,
  intervalDays: 7,
  bakRetentionDays: 14,
  tmpRetentionMinutes: 60,
  convGuardRetentionDays: 30,
  logMaxBytes: 1024 * 1024,
  logKeepLines: 300,
  worksCompressEnabled: true,
  worksKeepPlainDays: DEFAULT_WORKS_KEEP_PLAIN_DAYS,
  coldArchiveEnabled: false,
});

const ROTATABLE_LOGS = ['debug.log', 'backup.log', 'maintenance.log'];
const DREAM_QUEUE_FILE = 'dream-queue.json';
const MAINTENANCE_LOG_FILE = 'maintenance.log';
const MAX_DREAM_QUEUE_ITEMS = 50;

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function resolveNow(now) {
  const d = now !== undefined && now !== null ? new Date(now) : new Date();
  return Number.isFinite(d.getTime()) ? d : new Date();
}

function formatFileStamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate()),
    '-',
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds()),
  ].join('');
}

/**
 * 解析机械保洁配置（默认配置 + config.json.maintenance + 显式覆盖），全部数值严格钳制在安全范围内。
 * @param {string} [dataDir]
 * @param {object} [overrides]
 */
export function resolveMaintenanceConfig(dataDir = getDataDir(), overrides = {}) {
  const cfg = readLedgerConfig(dataDir)?.maintenance || {};
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const pickBool = (key, fallback) => {
    if (typeof ov[key] === 'boolean') return ov[key];
    if (typeof cfg[key] === 'boolean') return cfg[key];
    return fallback;
  };
  const pickInt = (key, min, max, fallback) => {
    const ovVal = clampInt(ov[key], min, max, null);
    if (ovVal !== null) return ovVal;
    const cfgVal = clampInt(cfg[key], min, max, null);
    if (cfgVal !== null) return cfgVal;
    return fallback;
  };

  return {
    enabled: pickBool('enabled', DEFAULT_MAINTENANCE_CONFIG.enabled),
    intervalDays: pickInt('intervalDays', 1, 90, DEFAULT_MAINTENANCE_CONFIG.intervalDays),
    bakRetentionDays: pickInt('bakRetentionDays', 1, 365, DEFAULT_MAINTENANCE_CONFIG.bakRetentionDays),
    tmpRetentionMinutes: pickInt('tmpRetentionMinutes', 5, 10080, DEFAULT_MAINTENANCE_CONFIG.tmpRetentionMinutes),
    convGuardRetentionDays: pickInt('convGuardRetentionDays', 1, 365, DEFAULT_MAINTENANCE_CONFIG.convGuardRetentionDays),
    logMaxBytes: pickInt('logMaxBytes', 65536, 20 * 1024 * 1024, DEFAULT_MAINTENANCE_CONFIG.logMaxBytes),
    logKeepLines: pickInt('logKeepLines', 50, 5000, DEFAULT_MAINTENANCE_CONFIG.logKeepLines),
    worksCompressEnabled: pickBool('worksCompressEnabled', DEFAULT_MAINTENANCE_CONFIG.worksCompressEnabled),
    worksKeepPlainDays: pickInt(
      'worksKeepPlainDays',
      MIN_WORKS_KEEP_PLAIN_DAYS,
      365,
      DEFAULT_MAINTENANCE_CONFIG.worksKeepPlainDays
    ),
    coldArchiveEnabled: pickBool('coldArchiveEnabled', DEFAULT_MAINTENANCE_CONFIG.coldArchiveEnabled),
  };
}

/**
 * 判断当前是否到达定期机械保洁周期（默认距上次保洁 >= 7 天或从未跑过）。
 * @param {string} [dataDir]
 * @param {{ now?: Date|string|number, config?: object }} [opts]
 */
export function shouldRunScheduledMaintenance(dataDir = getDataDir(), opts = {}) {
  const cfg = resolveMaintenanceConfig(dataDir, opts.config);
  if (!cfg.enabled) {
    return { due: false, reason: 'disabled', intervalDays: cfg.intervalDays, elapsedDays: null };
  }
  const state = readState(dataDir);
  const nowDate = resolveNow(opts.now);
  const lastRaw = state?.lastMaintenanceAt || '';
  if (!lastRaw) {
    return { due: true, reason: 'never-run', intervalDays: cfg.intervalDays, elapsedDays: null };
  }
  const lastMs = Date.parse(lastRaw);
  if (!Number.isFinite(lastMs)) {
    return { due: true, reason: 'invalid-timestamp', intervalDays: cfg.intervalDays, elapsedDays: null };
  }
  const elapsedDays = (nowDate.getTime() - lastMs) / 86400000;
  if (elapsedDays >= cfg.intervalDays) {
    return {
      due: true,
      reason: 'interval-reached',
      intervalDays: cfg.intervalDays,
      elapsedDays: Math.floor(elapsedDays),
    };
  }
  return {
    due: false,
    reason: 'not-due',
    intervalDays: cfg.intervalDays,
    elapsedDays: Math.max(0, Math.floor(elapsedDays)),
  };
}

// 只认 store 的损坏状态备份、原子写临时名和硬链接分片副本。
// 常见的 *.md.bak 无法和手工备份可靠区分，保留给用户自行处理。
function isManagedArtifact(rel) {
  if (/^state\.invalid-[a-f0-9]{64}\.bak$/.test(rel)) return true;
  if (/^memories\/[\w.-]{1,40}\.jsonl\.[a-f0-9]{32}\.tmp$/.test(rel)) return true;
  const tmp = /^(.+)\.\d+\.\d{13}\.\d+\.[a-f0-9]{6}\.tmp$/.exec(rel);
  if (!tmp) return false;
  const base = tmp[1];
  return /^(?:\.gitignore|(?:projects|preferences)\.md|(?:sessions|memories)\.jsonl)$/.test(base) ||
    /^(?:state|device|session-privacy|l3-cursors|dream-queue|dream-proposals)\.json$/.test(base) ||
    /^topics\/[^/]+\.md(?:\.bak)?$/.test(base) || ROTATABLE_LOGS.includes(base) ||
    /^state\.invalid-[a-f0-9]{64}\.bak$/.test(base);
}

/**
 * 安全扫描某目录下一层匹配后缀的普通文件（绝不跟随符号链接或目录）。
 * @param {string} dataDir
 * @param {string[]} subParts
 * @param {(name: string) => boolean} matcher
 * @param {number} cutoffMs
 */
function scanExpiredFiles(dataDir, subParts, matcher, cutoffMs) {
  const dirPath = subParts.length > 0 ? checkedPath(dataDir, ...subParts) : checkedPath(dataDir);
  const dirStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) {
    return { candidates: [], skippedSymlinks: 0 };
  }

  const candidates = [];
  let skippedSymlinks = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (!matcher(entry.name)) continue;
    if (entry.name.startsWith('.agy-memory.lock')) continue;
    let full;
    try {
      full = checkedPath(dataDir, ...subParts, entry.name);
    } catch {
      skippedSymlinks += 1;
      continue;
    }
    const st = fs.lstatSync(full, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isSymbolicLink()) {
      skippedSymlinks += 1;
      continue;
    }
    if (!st.isFile()) continue;
    if (st.mtimeMs <= cutoffMs) {
      candidates.push({
        relPath: [...subParts, entry.name].join('/'),
        fullPath: full,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
      });
    }
  }
  return { candidates, skippedSymlinks };
}

/**
 * 根据只读体检结果构建结构化的语义待办清单（保留用户对已有条目的 dismissed 忽略标记）。
 * @param {{ summary: object, details: object }} auditReport
 * @param {{ items?: Array<object> } | null} existingQueue
 * @param {string} nowIso
 */
export function buildDreamQueueItems(auditReport, existingQueue = null, nowIso = formatLocalISO(new Date())) {
  const d = auditReport?.details || {};
  const prevMap = new Map();
  if (Array.isArray(existingQueue?.items)) {
    for (const item of existingQueue.items) {
      if (item && typeof item.id === 'string') {
        prevMap.set(item.id, item);
      }
    }
  }

  const rawItems = [];
  const pushItem = (id, kind, severity, workspace, title, detail, suggestedAction, meta = {}) => {
    const prev = prevMap.get(id);
    rawItems.push({
      id,
      kind,
      severity,
      workspace: workspace || 'global',
      title,
      detail,
      suggestedAction,
      meta,
      detectedAt: prev?.detectedAt || nowIso,
      lastSeenAt: nowIso,
      dismissed: Boolean(prev?.dismissed),
      ...(prev?.dismissedAt ? { dismissedAt: prev.dismissedAt } : {}),
    });
  };

  for (const p of d.longProjectDetails || []) {
    pushItem(
      `long-project:${p.workspace}`,
      'sink_project_detail',
      'warn',
      p.workspace,
      `项目地图细节偏长：[${p.workspace}]（${p.length} 字）`,
      `当前细节 ${p.length} 字（建议 ≤ 350 字），建议把历史细节沉入长期记忆后再精简项目备忘。`,
      '提炼 1–2 条长期记忆并精简 projects.md 细节至 ≤ 350 字',
      { workspace: p.workspace, length: p.length }
    );
  }

  for (const pair of d.duplicates || []) {
    const ids = [pair.a?.id || '', pair.b?.id || ''].sort();
    pushItem(
      `dup-memory:${ids[0]}:${ids[1]}`,
      'merge_duplicate_memory',
      'warn',
      pair.a?.workspace || pair.b?.workspace || 'global',
      `高相似重复记忆候选（相似度 ${pair.similarity}%）`,
      `${pair.a?.id}「${pair.a?.summary || ''}」 ↔ ${pair.b?.id}「${pair.b?.summary || ''}」`,
      '核对原文后用 supersedes 合并为更完整的一条，或遗忘冗余旧条',
      { similarity: pair.similarity, idA: pair.a?.id || '', idB: pair.b?.id || '' }
    );
  }

  for (const m of d.longMemSummaries || []) {
    pushItem(
      `long-summary:${m.id}`,
      'trim_memory_summary',
      'info',
      m.workspace,
      `记忆摘要偏长：${m.id}（${m.length} 字）`,
      `摘要「${m.summary}」超过 110 字，影响开场与检索阅读效率。`,
      '用 supersedes 精简一句话摘要，将展开细节移至 detail 字段',
      { id: m.id, length: m.length }
    );
  }

  for (const sp of d.staleProjects || []) {
    pushItem(
      `stale-project:${sp.workspace}`,
      'archive_stale_project',
      'info',
      sp.workspace,
      `陈旧项目地图：[${sp.workspace}]`,
      `最后更新：${sp.updatedAt}（${sp.ageDays === null ? '时间未知' : `已 ${sp.ageDays} 天未更新`}）。`,
      '确认项目是否已收官或归档，精简现状描述',
      { workspace: sp.workspace, updatedAt: sp.updatedAt, ageDays: sp.ageDays }
    );
  }

  for (const ds of d.danglingSupersedes || []) {
    pushItem(
      `dangling-supersedes:${ds.id}`,
      'fix_lineage',
      'warn',
      'global',
      `悬空 supersedes 引用：${ds.id}`,
      `条目 ${ds.id} 指向不存在的旧 ID ${ds.target}。`,
      '核对历史记录，必要时清理或重新记录正确更正链',
      { id: ds.id, target: ds.target }
    );
  }

  for (const fc of d.forkConflicts || []) {
    pushItem(
      `fork-conflict:${fc.oldId}`,
      'fix_lineage',
      'warn',
      'global',
      `supersedes 分叉冲突：${fc.oldId}`,
      `旧条目 ${fc.oldId} 同时被多条活跃记忆替代（${(fc.newIds || []).join(', ')}）。`,
      '保留最新结论并将多余分支合并或标为遗忘',
      { oldId: fc.oldId, newIds: fc.newIds || [] }
    );
  }

  for (const bl of d.brokenLinks || []) {
    pushItem(
      `broken-link:${bl.fromSlug}:${bl.targetSlug}`,
      'fix_topic',
      'warn',
      'global',
      `主题断链：[[${bl.fromTitle}]] → [[${bl.targetRaw}]]`,
      `跨区主题「${bl.fromTitle}」引用了不存在的双链目标 [[${bl.targetRaw}]]。`,
      '补建目标主题或修正链接名称',
      { fromSlug: bl.fromSlug, targetRaw: bl.targetRaw }
    );
  }

  for (const ms of d.missingSourceTopics || []) {
    pushItem(
      `missing-source-topic:${ms.slug}`,
      'fix_topic',
      'info',
      'global',
      `主题缺少来源标注：[[${ms.title}]]`,
      `主题页「${ms.title}」未声明 workspaces 且正文未标注来源。`,
      '通过 memory_topic 补齐 workspaces 与（来源:[工作区]）',
      { slug: ms.slug, title: ms.title }
    );
  }

  for (const ot of d.orphanTopics || []) {
    pushItem(
      `orphan-topic:${ot.slug}`,
      'fix_topic',
      'info',
      'global',
      `孤儿主题页：[[${ot.title}]]`,
      `主题页「${ot.title}」无入链、未置顶且未被活跃记忆标签引用。`,
      '补充 [[双链]] 关联、置顶或确认是否合并归档',
      { slug: ot.slug, title: ot.title }
    );
  }

  for (const ov of d.oversizedTopics || []) {
    pushItem(
      `oversized-topic:${ov.slug}`,
      'fix_topic',
      'info',
      'global',
      `超大主题页：[[${ov.title}]]（${ov.length} 字）`,
      `主题页正文超过 4000 字，建议拆分为子主题并通过 [[双链]] 互连。`,
      '按子专题拆分并建立双向链接',
      { slug: ov.slug, title: ov.title, length: ov.length }
    );
  }

  for (const so of d.sectionOverflows || []) {
    pushItem(
      `section-overflow:${so.section}`,
      'rebalance_budget',
      'warn',
      'global',
      `子板块路标溢出：${so.label}`,
      so.detail,
      '归档陈旧条目或在 config.json 适度调整路标上限',
      { section: so.section, omitted: so.omitted }
    );
  }

  return rawItems.slice(0, MAX_DREAM_QUEUE_ITEMS);
}

/**
 * 读取本地清醒梦语义待办队列（严格只读，损坏时安全返回空队列）。
 * @param {string} [dataDir]
 */
export function readDreamQueue(dataDir = getDataDir()) {
  try {
    const queuePath = ordinaryFile(checkedPath(dataDir, DREAM_QUEUE_FILE));
    if (!fs.existsSync(queuePath)) {
      return { schemaVersion: 1, updatedAt: '', overallHealth: 'UNKNOWN', items: [] };
    }
    const stat = fs.lstatSync(queuePath);
    if (stat.size > 2 * 1024 * 1024) {
      return { schemaVersion: 1, updatedAt: '', overallHealth: 'UNKNOWN', items: [] };
    }
    const parsed = redactFields(JSON.parse(fs.readFileSync(queuePath, 'utf8')));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) {
      return { schemaVersion: 1, updatedAt: '', overallHealth: 'UNKNOWN', items: [] };
    }
    return {
      schemaVersion: Number(parsed.schemaVersion) || 1,
      updatedAt: String(parsed.updatedAt || ''),
      overallHealth: String(parsed.overallHealth || 'UNKNOWN'),
      items: parsed.items,
    };
  } catch {
    return { schemaVersion: 1, updatedAt: '', overallHealth: 'UNKNOWN', items: [] };
  }
}

function writeDreamQueueUnlocked(dataDir, queue) {
  const queuePath = ordinaryFile(checkedPath(dataDir, DREAM_QUEUE_FILE));
  atomicWriteFile(queuePath, JSON.stringify(redactFields(queue), null, 2) + '\n');
}

/**
 * 标记或恢复某条语义待办的忽略状态（供面板与工具使用）。
 * @param {string} [dataDir]
 * @param {string} itemId
 * @param {boolean} [dismissed]
 */
export function setDreamQueueItemDismissed(dataDir = getDataDir(), itemId, dismissed = true) {
  const id = String(itemId || '').trim();
  if (!id) throw new Error('请指定待办条目 ID');
  return withFileLock(dataDir, () => {
    const queue = readDreamQueue(dataDir);
    const target = queue.items.find((item) => item.id === id);
    if (!target) {
      return { ok: false, error: `未找到待办条目：${id}` };
    }
    target.dismissed = Boolean(dismissed);
    if (target.dismissed) {
      target.dismissedAt = formatLocalISO(new Date());
    } else {
      delete target.dismissedAt;
    }
    queue.updatedAt = formatLocalISO(new Date());
    writeDreamQueueUnlocked(dataDir, queue);
    return { ok: true, item: target, queue };
  });
}

/**
 * 在已有体检结果后同步刷新 dream-queue.json（供 memory_audit / UI 体检复用）。
 * @param {string} [dataDir]
 * @param {{ summary: object, details: object }} auditReport
 * @param {Date|string|number} [now]
 */
export function syncDreamQueueFromAudit(dataDir = getDataDir(), auditReport, now = new Date()) {
  const nowIso = formatLocalISO(resolveNow(now));
  return withFileLock(dataDir, () => {
    const prev = readDreamQueue(dataDir);
    const items = buildDreamQueueItems(auditReport, prev, nowIso);
    const next = {
      schemaVersion: 1,
      updatedAt: nowIso,
      overallHealth: auditReport?.summary?.overallHealth || 'OK',
      items,
    };
    writeDreamQueueUnlocked(dataDir, next);
    return next;
  });
}

/**
 * 对账本执行零 LLM 确定性机械保洁（支持 dryRun 严格只读预演）。
 * 严禁修改活跃记忆分片（memories/*.jsonl / memories.jsonl）或覆写 lastAuditAt。
 * @param {string} [dataDir]
 * @param {{
 *   dryRun?: boolean,
 *   now?: Date|string|number,
 *   config?: object,
 *   trigger?: 'manual'|'auto-backup'|'cli'|'ui'
 * }} [opts]
 */
export function runMaintenance(dataDir = getDataDir(), opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const trigger = String(opts.trigger || 'manual').trim() || 'manual';
  const nowDate = resolveNow(opts.now);
  const nowMs = nowDate.getTime();
  const nowIso = formatLocalISO(nowDate);

  if (!dryRun) {
    ensureStore(dataDir);
  }
  const cfg = resolveMaintenanceConfig(dataDir, opts.config);

  const bakCutoffMs = nowMs - cfg.bakRetentionDays * 86400000;
  const tmpCutoffMs = nowMs - cfg.tmpRetentionMinutes * 60000;
  const convCutoffMs = nowMs - cfg.convGuardRetentionDays * 86400000;

  const warnings = [];

  const executeFileOps = () => {
    const managed = ({ relPath }) => {
      if (isManagedArtifact(relPath)) return true;
      if (dryRun) warnings.push(`来源不明，保留文件：${relPath}`);
      return false;
    };
    // 1. 超期 .bak 仅清理白名单命名
    const rootBaks = scanExpiredFiles(dataDir, [], (name) => name.toLowerCase().endsWith('.bak'), bakCutoffMs);
    const topicBaks = scanExpiredFiles(dataDir, ['topics'], (name) => name.toLowerCase().endsWith('.bak'), bakCutoffMs);
    const memBaks = scanExpiredFiles(dataDir, ['memories'], (name) => name.toLowerCase().endsWith('.bak'), bakCutoffMs);
    const expiredBaks = [...rootBaks.candidates, ...topicBaks.candidates, ...memBaks.candidates].filter(managed);
    const skippedBakSymlinks = rootBaks.skippedSymlinks + topicBaks.skippedSymlinks + memBaks.skippedSymlinks;

    let removedBakBytes = 0;
    const removedBaks = [];
    for (const item of expiredBaks) {
      if (!dryRun) {
        try {
          fs.unlinkSync(item.fullPath);
          removedBaks.push(item.relPath);
          removedBakBytes += item.sizeBytes;
        } catch {
          warnings.push(`跳过无法清理的备份文件：${item.relPath}`);
        }
      } else {
        removedBaks.push(item.relPath);
        removedBakBytes += item.sizeBytes;
      }
    }

    // 2. 扫描并清理超期残留 .tmp（根目录 + memories/ + topics/）
    const rootTmps = scanExpiredFiles(dataDir, [], (name) => name.toLowerCase().endsWith('.tmp'), tmpCutoffMs);
    const memTmps = scanExpiredFiles(dataDir, ['memories'], (name) => name.toLowerCase().endsWith('.tmp'), tmpCutoffMs);
    const topicTmps = scanExpiredFiles(dataDir, ['topics'], (name) => name.toLowerCase().endsWith('.tmp'), tmpCutoffMs);
    const staleTmps = [...rootTmps.candidates, ...memTmps.candidates, ...topicTmps.candidates].filter(managed);
    const skippedTmpSymlinks = rootTmps.skippedSymlinks + memTmps.skippedSymlinks + topicTmps.skippedSymlinks;

    let removedTmpBytes = 0;
    const removedTmps = [];
    for (const item of staleTmps) {
      if (!dryRun) {
        try {
          fs.unlinkSync(item.fullPath);
          removedTmps.push(item.relPath);
          removedTmpBytes += item.sizeBytes;
        } catch {
          warnings.push(`跳过无法清理的临时文件：${item.relPath}`);
        }
      } else {
        removedTmps.push(item.relPath);
        removedTmpBytes += item.sizeBytes;
      }
    }

    if (skippedBakSymlinks + skippedTmpSymlinks > 0) {
      warnings.push(`已跳过 ${skippedBakSymlinks + skippedTmpSymlinks} 个非普通文件或符号链接`);
    }

    // 3. 日志体积轮转（> logMaxBytes 时保留末尾 logKeepLines 行）
    const rotatedLogs = [];
    for (const logName of ROTATABLE_LOGS) {
      let logPath;
      try {
        logPath = checkedPath(dataDir, logName);
      } catch {
        continue;
      }
      const st = fs.lstatSync(logPath, { throwIfNoEntry: false });
      if (!st || !st.isFile() || st.isSymbolicLink()) continue;
      if (st.size <= cfg.logMaxBytes) continue;

      const raw = fs.readFileSync(logPath, 'utf8');
      const lines = raw.split(/\r?\n/).filter((line) => line.trim().length > 0);
      const kept = lines.slice(-cfg.logKeepLines);
      const nextContent = kept.length > 0 ? kept.join('\n') + '\n' : '';
      const nextBytes = Buffer.byteLength(nextContent, 'utf8');
      const trimmedLines = Math.max(0, lines.length - kept.length);

      if (!dryRun) {
        atomicWriteFile(logPath, nextContent);
      }
      rotatedLogs.push({
        file: logName,
        beforeBytes: st.size,
        afterBytes: nextBytes,
        trimmedLines,
      });
    }

    // 4. sessions.jsonl 损坏行安全隔离（原文件先拷入 quarantine/，再原子写回合法行）
    const sessionsPath = checkedPath(dataDir, 'sessions.jsonl');
    const sessStat = fs.lstatSync(sessionsPath, { throwIfNoEntry: false });
    let quarantinedSessions = { badLines: 0, keptRows: 0, quarantineFile: '' };
    if (sessStat && sessStat.isFile() && !sessStat.isSymbolicLink()) {
      const stats = readJsonlWithStats(sessionsPath);
      if (stats.badLines > 0) {
        const qName = `sessions-${formatFileStamp(nowDate)}.jsonl`;
        if (!dryRun) {
          const qDir = checkedPath(dataDir, 'quarantine');
          fs.mkdirSync(qDir, { recursive: true, mode: 0o700 });
          let qPath = ordinaryFile(checkedPath(dataDir, 'quarantine', qName));
          if (fs.existsSync(qPath)) {
            qPath = ordinaryFile(checkedPath(dataDir, 'quarantine', `sessions-${formatFileStamp(nowDate)}-${Date.now()}.jsonl`));
          }
          fs.copyFileSync(sessionsPath, qPath, fs.constants.COPYFILE_EXCL);
          writeJsonl(sessionsPath, redactFields(stats.rows));
          quarantinedSessions = {
            badLines: stats.badLines,
            keptRows: stats.rows.length,
            quarantineFile: path.relative(dataDir, qPath).replace(/\\/g, '/'),
          };
        } else {
          quarantinedSessions = {
            badLines: stats.badLines,
            keptRows: stats.rows.length,
            quarantineFile: `quarantine/${qName}`,
          };
        }
      }
    }

    // 5. 预留二期扩展槽位：冷归档（一期严格不改写活跃记忆分片）
    const coldArchive = cfg.coldArchiveEnabled
      ? { skipped: true, reason: '冷归档二期预留，当前未改写活跃分片' }
      : { skipped: true, reason: 'disabled' };

    return {
      removedBaks,
      removedBakBytes,
      removedTmps,
      removedTmpBytes,
      rotatedLogs,
      quarantinedSessions,
      coldArchive,
    };
  };

  const fileOpsResult = dryRun ? executeFileOps() : withFileLock(dataDir, executeFileOps);

  // 5.5 L3 works/ 分层压缩（严格只压缩超过 7 天明文窗口的 works/*.jsonl，绝不删除任何历史记录、绝不触碰 journal/）
  const compressedWorks = cfg.worksCompressEnabled
    ? compressOldWorksShards(dataDir, {
        dryRun,
        now: nowDate,
        keepPlainDays: cfg.worksKeepPlainDays,
        l3Dir: opts.l3Dir,
      })
    : {
        ok: true,
        dryRun,
        keepPlainDays: cfg.worksKeepPlainDays,
        cutoffDate: '',
        scannedPlainFiles: 0,
        keptRecentFiles: 0,
        compressedCount: 0,
        beforeBytes: 0,
        afterBytes: 0,
        savedBytes: 0,
        files: [],
        warnings: [],
      };
  if (Array.isArray(compressedWorks.warnings) && compressedWorks.warnings.length > 0) {
    warnings.push(...compressedWorks.warnings);
  }

  // 6. 清理 state.json 中超期 convGuard 僵尸会话（不触碰 lastAuditAt）
  let prunedConvGuards = 0;
  if (dryRun) {
    const st = readState(dataDir);
    const guard = st?.convGuard || {};
    for (const entry of Object.values(guard)) {
      const ts = Date.parse(entry?.lastSeenAt || '');
      if (Number.isFinite(ts) && ts < convCutoffMs) {
        prunedConvGuards += 1;
      }
    }
  } else {
    updateState(dataDir, (prev) => {
      const prevGuard = prev?.convGuard || {};
      const nextGuard = {};
      for (const [convId, entry] of Object.entries(prevGuard)) {
        const ts = Date.parse(entry?.lastSeenAt || '');
        if (Number.isFinite(ts) && ts < convCutoffMs) {
          prunedConvGuards += 1;
          continue;
        }
        nextGuard[convId] = entry;
      }
      return {
        ...prev,
        convGuard: nextGuard,
      };
    });
  }

  // 7. 运行严格只读体检并同步生成/刷新 dream-queue.json
  const auditReport = auditMemories(dataDir, { now: nowDate });
  const prevQueue = readDreamQueue(dataDir);
  const queueItems = buildDreamQueueItems(auditReport, prevQueue, nowIso);
  const activeQueueCount = queueItems.filter((item) => !item.dismissed).length;
  const dreamQueue = {
    schemaVersion: 1,
    updatedAt: nowIso,
    overallHealth: auditReport.summary.overallHealth,
    items: queueItems,
  };

  const reclaimedBytes =
    fileOpsResult.removedBakBytes +
    fileOpsResult.removedTmpBytes +
    fileOpsResult.rotatedLogs.reduce((sum, r) => sum + Math.max(0, r.beforeBytes - r.afterBytes), 0) +
    (compressedWorks.savedBytes || 0);

  const summary = {
    ts: nowIso,
    dryRun,
    trigger,
    removedBakCount: fileOpsResult.removedBaks.length,
    removedTmpCount: fileOpsResult.removedTmps.length,
    rotatedLogCount: fileOpsResult.rotatedLogs.length,
    quarantinedSessionBadLines: fileOpsResult.quarantinedSessions.badLines,
    prunedConvGuards,
    compressedWorksCount: compressedWorks.compressedCount || 0,
    compressedWorksSavedBytes: compressedWorks.savedBytes || 0,
    reclaimedBytes,
    overallHealth: auditReport.summary.overallHealth,
    dreamQueueTotal: queueItems.length,
    dreamQueueActive: activeQueueCount,
    warningsCount: warnings.length,
  };

  if (!dryRun) {
    withFileLock(dataDir, () => {
      writeDreamQueueUnlocked(dataDir, dreamQueue);
      try {
        const logPath = ordinaryFile(checkedPath(dataDir, MAINTENANCE_LOG_FILE));
        const logEntry = redactFields({
          ...summary,
          ...(warnings.length > 0 ? { warnings } : {}),
        });
        fs.appendFileSync(logPath, JSON.stringify(logEntry) + '\n', { mode: 0o600 });
      } catch {
        // 日志写入失败不影响保洁主结果
      }
    });

    updateState(dataDir, (prev) => ({
      ...prev,
      lastMaintenanceAt: nowIso,
      lastMaintenanceSummary: redactFields(summary),
    }));
  }

  return {
    ok: true,
    dryRun,
    trigger,
    config: cfg,
    summary,
    actions: {
      removedBaks: fileOpsResult.removedBaks,
      removedTmpFiles: fileOpsResult.removedTmps,
      rotatedLogs: fileOpsResult.rotatedLogs,
      quarantinedSessions: fileOpsResult.quarantinedSessions,
      prunedConvGuards,
      compressedWorks,
      coldArchive: fileOpsResult.coldArchive,
    },
    dreamQueue,
    auditSummary: auditReport.summary,
    warnings,
  };
}

/**
 * 严格只读预演机械保洁（不写入或删除任何文件）。
 * @param {string} [dataDir]
 * @param {{ now?: Date|string|number, config?: object }} [opts]
 */
export function inspectMaintenance(dataDir = getDataDir(), opts = {}) {
  return runMaintenance(dataDir, { ...opts, dryRun: true, trigger: 'inspect' });
}

/**
 * 读取当前机械保洁状态、周期倒计时、最近历史记录及语义待办队列（严格只读）。
 * @param {string} [dataDir]
 * @param {{ now?: Date|string|number, historyLimit?: number }} [opts]
 */
export function readMaintenanceStatus(dataDir = getDataDir(), opts = {}) {
  const nowDate = resolveNow(opts.now);
  const cfg = resolveMaintenanceConfig(dataDir);
  const state = readState(dataDir);
  const schedule = shouldRunScheduledMaintenance(dataDir, { now: nowDate, config: cfg });
  const dreamQueue = readDreamQueue(dataDir);
  const historyLimit = clampInt(opts.historyLimit, 1, 20, 5);

  let history = [];
  try {
    const logPath = checkedPath(dataDir, MAINTENANCE_LOG_FILE);
    const st = fs.lstatSync(logPath, { throwIfNoEntry: false });
    if (st && st.isFile() && !st.isSymbolicLink() && st.size <= 5 * 1024 * 1024) {
      const lines = fs
        .readFileSync(logPath, 'utf8')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
      for (const line of lines.slice(-historyLimit).reverse()) {
        try {
          const parsed = redactFields(JSON.parse(line));
          if (parsed && typeof parsed === 'object') history.push(parsed);
        } catch {
          // 跳过异常日志行
        }
      }
    }
  } catch {
    history = [];
  }

  return {
    config: cfg,
    schedule,
    lastMaintenanceAt: state?.lastMaintenanceAt || '',
    lastAuditAt: state?.lastAuditAt || '',
    lastSummary: state?.lastMaintenanceSummary || null,
    dreamQueue,
    history,
  };
}
