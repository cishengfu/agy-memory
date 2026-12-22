import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { auditMemories, MAX_PROJECT_DETAIL_CHARS } from './audit.mjs';
import { checkedPath, ordinaryFile } from './fs-safe.mjs';
import { readDreamQueue, readMaintenanceStatus, syncDreamQueueFromAudit } from './maintain.mjs';
import { redactFields } from './redact.mjs';
import {
  addMemory,
  atomicWriteFile,
  collectSupersededChain,
  ensureStore,
  forgetMemory,
  getActiveMemories,
  getDataDir,
  getDeviceId,
  getDeviceShardPath,
  markAuditCompleted,
  parseProjects,
  readAllMemoriesWithStats,
  readProjects,
  upsertProject,
  withFileLock,
} from './store.mjs';
import { readTopic, writeTopic } from './topics.mjs';
import { formatLocalISO } from './workspace.mjs';

const PROPOSALS_FILE = 'dream-proposals.json';
const SNAPSHOTS_DIR = 'dream-snapshots';
const MAX_SNAPSHOTS = 10;
const MAX_PROPOSALS_HISTORY = 60;
const MAX_TRIMMED_SUMMARY_CHARS = 110;
const SNAPSHOT_ID_RE = /^snap-\d{8}-\d{6}-[a-f0-9]{6}$/;
const PROPOSAL_ID_RE = /^dream-\d{8}-[a-f0-9]{6}$/;

export const DREAM_PROPOSAL_KINDS = Object.freeze([
  'sink_project_detail',
  'merge_memory',
  'trim_summary',
  'forget_memory',
  'update_project',
  'fix_topic',
]);

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function formatStamp(date) {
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

function formatDateCompact(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function generateProposalId(now) {
  return `dream-${formatDateCompact(now)}-${crypto.randomBytes(3).toString('hex')}`;
}

function generateSnapshotId(now) {
  return `snap-${formatStamp(now)}-${crypto.randomBytes(3).toString('hex')}`;
}

function resolveUniqueActiveMemory(activeMemories, idOrPrefix) {
  const raw = String(idOrPrefix || '').trim();
  if (!raw) return { ok: false, error: '记忆 ID 不能为空' };
  const exact = activeMemories.find((m) => m.id === raw);
  if (exact) return { ok: true, record: exact };
  const matches = activeMemories.filter((m) => m.id && m.id.startsWith(raw));
  if (matches.length === 1) return { ok: true, record: matches[0] };
  if (matches.length > 1) return { ok: false, error: `记忆 ID 前缀「${raw}」命中多条活跃记录，请传完整 ID` };
  return { ok: false, error: `未找到活跃记忆：${raw}` };
}

/**
 * 读取本地清醒梦提案文件（严格只读，异常返回空列表）。
 * @param {string} [dataDir]
 */
export function readDreamProposals(dataDir = getDataDir()) {
  try {
    const filePath = ordinaryFile(checkedPath(dataDir, PROPOSALS_FILE));
    if (!fs.existsSync(filePath)) {
      return { schemaVersion: 1, updatedAt: '', proposals: [] };
    }
    const stat = fs.lstatSync(filePath);
    if (stat.size > 4 * 1024 * 1024) {
      return { schemaVersion: 1, updatedAt: '', proposals: [] };
    }
    const parsed = redactFields(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.proposals)) {
      return { schemaVersion: 1, updatedAt: '', proposals: [] };
    }
    return {
      schemaVersion: Number(parsed.schemaVersion) || 1,
      updatedAt: String(parsed.updatedAt || ''),
      proposals: parsed.proposals,
    };
  } catch {
    return { schemaVersion: 1, updatedAt: '', proposals: [] };
  }
}

function writeDreamProposalsUnlocked(dataDir, store) {
  const all = Array.isArray(store.proposals) ? store.proposals : [];
  const pending = all.filter((p) => p.status === 'pending');
  const settled = all.filter((p) => p.status !== 'pending');
  const maxSettled = Math.max(0, MAX_PROPOSALS_HISTORY - pending.length);
  const kept = [...pending, ...settled.slice(-maxSettled)];
  const next = {
    schemaVersion: 1,
    updatedAt: store.updatedAt || formatLocalISO(new Date()),
    proposals: kept,
  };
  const filePath = ordinaryFile(checkedPath(dataDir, PROPOSALS_FILE));
  atomicWriteFile(filePath, JSON.stringify(redactFields(next), null, 2) + '\n');
  return next;
}

/**
 * 列出本地回滚快照清单（按时间倒序，严格只读）。
 * @param {string} [dataDir]
 */
export function listDreamSnapshots(dataDir = getDataDir()) {
  try {
    const root = checkedPath(dataDir, SNAPSHOTS_DIR);
    const st = fs.lstatSync(root, { throwIfNoEntry: false });
    if (!st || !st.isDirectory() || st.isSymbolicLink()) return [];
    const list = [];
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !SNAPSHOT_ID_RE.test(entry.name)) continue;
      try {
        const manifestPath = ordinaryFile(checkedPath(dataDir, SNAPSHOTS_DIR, entry.name, 'manifest.json'));
        if (!fs.existsSync(manifestPath)) continue;
        const parsed = redactFields(JSON.parse(fs.readFileSync(manifestPath, 'utf8')));
        if (parsed && parsed.id === entry.name) {
          list.push({
            id: parsed.id,
            createdAt: parsed.createdAt || '',
            proposalIds: Array.isArray(parsed.proposalIds) ? parsed.proposalIds : [],
            fileCount: Array.isArray(parsed.files) ? parsed.files.length : 0,
            rolledBackAt: parsed.rolledBackAt || '',
          });
        }
      } catch {
        // 跳过损坏快照条目
      }
    }
    return list.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  } catch {
    return [];
  }
}

/**
 * 汇总当前清醒梦完整状态（机械保洁状态、语义待办、待审/历史提案、可回滚快照）。
 * @param {string} [dataDir]
 * @param {{ now?: Date|string|number }} [opts]
 */
export function getDreamStatus(dataDir = getDataDir(), opts = {}) {
  const maintenance = readMaintenanceStatus(dataDir, opts);
  const proposalsStore = readDreamProposals(dataDir);
  const snapshots = listDreamSnapshots(dataDir);
  const pendingProposals = proposalsStore.proposals.filter((p) => p.status === 'pending');

  return {
    maintenance,
    queue: maintenance.dreamQueue,
    proposals: proposalsStore.proposals,
    pendingProposalCount: pendingProposals.length,
    snapshots,
    latestRollbackableSnapshot: snapshots.find((s) => !s.rolledBackAt) || null,
  };
}

/**
 * 校验并标准化单条提案，同时从当前账本读取真实 before 原文（防 AI 编造改前内容）。
 */
function buildValidatedProposal(dataDir, raw, { activeMemories, allRows, projectsMap, now, nowIso }) {
  if (!raw || typeof raw !== 'object') {
    throw new Error('提案必须为对象');
  }
  const kind = String(raw.kind || '').trim();
  if (!DREAM_PROPOSAL_KINDS.includes(kind)) {
    throw new Error(`不支持的提案类型：${kind}（允许：${DREAM_PROPOSAL_KINDS.join(', ')}）`);
  }
  const payload = raw.payload && typeof raw.payload === 'object' ? raw.payload : {};
  const reason = String(raw.reason || '').trim() || '依据清醒梦体检建议进行结构优化';
  const queueItemId = String(raw.queueItemId || '').trim();
  let title = String(raw.title || '').trim();
  let workspace = String(raw.workspace || payload.workspace || '').trim() || 'global';
  let before = {};
  let cleanPayload = {};

  if (kind === 'sink_project_detail') {
    const ws = String(payload.workspace || raw.workspace || '').trim();
    if (!ws) throw new Error('sink_project_detail 必须指定 payload.workspace');
    const existing = projectsMap.get(ws.toLowerCase());
    if (!existing) throw new Error(`项目地图中未找到工作区：${ws}`);
    const nextDetail = String(payload.detail ?? '').trim();
    if (nextDetail.length > MAX_PROJECT_DETAIL_CHARS) {
      throw new Error(`精简后的项目细节仍超限（${nextDetail.length} > ${MAX_PROJECT_DETAIL_CHARS} 字）`);
    }
    const memories = Array.isArray(payload.memories) ? payload.memories : [];
    if (memories.length === 0 || memories.length > 5) {
      throw new Error('sink_project_detail 必须提供 1–5 条沉入长期记忆的 memories 摘要');
    }
    const cleanMemories = memories.map((m, idx) => {
      const summary = String(m?.summary || '').trim();
      if (!summary) throw new Error(`第 ${idx + 1} 条沉降记忆缺少 summary`);
      return {
        summary,
        detail: String(m?.detail || '').trim(),
        category: ['decision', 'lesson', 'architecture', 'workflow', 'note'].includes(m?.category)
          ? m.category
          : 'lesson',
        tags: Array.isArray(m?.tags) ? m.tags.map((t) => String(t).trim()).filter(Boolean) : [],
      };
    });
    workspace = existing.workspace;
    const nextSummary = String(payload.summary || '').trim() || existing.summary;
    before = {
      workspace: existing.workspace,
      summary: existing.summary,
      detail: existing.detail,
      detailLength: (existing.detail || '').length,
    };
    cleanPayload = {
      workspace: existing.workspace,
      summary: nextSummary,
      detail: nextDetail,
      workspacePath: existing.workspacePath || '',
      memories: cleanMemories,
    };
    if (!title) {
      title = `沉降 [${existing.workspace}] 项目细节（${before.detailLength} 字 → ${nextDetail.length} 字，沉淀 ${cleanMemories.length} 条记忆）`;
    }
  } else if (kind === 'merge_memory') {
    const sup = resolveUniqueActiveMemory(activeMemories, payload.supersedesId);
    if (!sup.ok) throw new Error(`merge_memory.supersedesId 无效：${sup.error}`);
    const keepSummary = String(payload.keepSummary || '').trim();
    if (!keepSummary) throw new Error('merge_memory 必须提供 payload.keepSummary');
    if (keepSummary.length > MAX_TRIMMED_SUMMARY_CHARS) {
      throw new Error(`合并后的 keepSummary 偏长（${keepSummary.length} > ${MAX_TRIMMED_SUMMARY_CHARS} 字）`);
    }
    const rawForgetIds = Array.isArray(payload.forgetIds) ? payload.forgetIds : [];
    const forgetRecords = [];
    const seen = new Set([sup.record.id]);
    for (const fid of rawForgetIds) {
      const resolved = resolveUniqueActiveMemory(activeMemories, fid);
      if (!resolved.ok) throw new Error(`merge_memory.forgetIds 无效：${resolved.error}`);
      if (seen.has(resolved.record.id)) continue;
      seen.add(resolved.record.id);
      forgetRecords.push(resolved.record);
    }
    workspace = String(payload.workspace || sup.record.workspace || 'global').trim() || 'global';
    before = {
      supersedes: { id: sup.record.id, workspace: sup.record.workspace, summary: sup.record.summary, detail: sup.record.detail || '' },
      forgetTargets: forgetRecords.map((r) => ({ id: r.id, workspace: r.workspace, summary: r.summary })),
    };
    cleanPayload = {
      workspace,
      supersedesId: sup.record.id,
      forgetIds: forgetRecords.map((r) => r.id),
      keepSummary,
      keepDetail: String(payload.keepDetail ?? '').trim(),
      category: ['decision', 'lesson', 'architecture', 'workflow', 'note'].includes(payload.category)
        ? payload.category
        : sup.record.category || 'lesson',
      tags: Array.isArray(payload.tags)
        ? payload.tags.map((t) => String(t).trim()).filter(Boolean)
        : Array.isArray(sup.record.tags)
          ? sup.record.tags
          : [],
      reason: String(payload.reason || reason).trim(),
    };
    if (!title) {
      title = `合并 ${1 + forgetRecords.length} 条相似记忆（保留主链 ${sup.record.id}）`;
    }
  } else if (kind === 'trim_summary') {
    const target = resolveUniqueActiveMemory(activeMemories, payload.targetId);
    if (!target.ok) throw new Error(`trim_summary.targetId 无效：${target.error}`);
    const newSummary = String(payload.newSummary || '').trim();
    if (!newSummary) throw new Error('trim_summary 必须提供 payload.newSummary');
    if (newSummary.length > MAX_TRIMMED_SUMMARY_CHARS) {
      throw new Error(`精简后的 newSummary 仍超限（${newSummary.length} > ${MAX_TRIMMED_SUMMARY_CHARS} 字）`);
    }
    workspace = target.record.workspace || 'global';
    before = {
      id: target.record.id,
      summary: target.record.summary,
      summaryLength: (target.record.summary || '').length,
      detail: target.record.detail || '',
    };
    cleanPayload = {
      targetId: target.record.id,
      workspace,
      newSummary,
      newDetail: String(payload.newDetail ?? target.record.detail ?? '').trim(),
      category: ['decision', 'lesson', 'architecture', 'workflow', 'note'].includes(payload.category)
        ? payload.category
        : target.record.category || 'lesson',
      tags: Array.isArray(payload.tags)
        ? payload.tags.map((t) => String(t).trim()).filter(Boolean)
        : Array.isArray(target.record.tags)
          ? target.record.tags
          : [],
    };
    if (!title) {
      title = `精简记忆摘要 ${target.record.id}（${before.summaryLength} 字 → ${newSummary.length} 字）`;
    }
  } else if (kind === 'forget_memory') {
    const target = resolveUniqueActiveMemory(activeMemories, payload.targetId);
    if (!target.ok) throw new Error(`forget_memory.targetId 无效：${target.error}`);
    workspace = target.record.workspace || 'global';
    const cascadeSuperseded = Boolean(payload.cascadeSuperseded);
    const rowsForChain = Array.isArray(allRows) ? allRows : activeMemories;
    const rawExcludeIds = Array.isArray(payload.excludeIds)
      ? payload.excludeIds.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const cleanExcludeIds = [];
    const seenEx = new Set();
    for (const rawEx of rawExcludeIds) {
      const exact = rowsForChain.filter((r) => r.id === rawEx);
      const matched = exact.length > 0 ? exact : rowsForChain.filter((r) => r.id && r.id.startsWith(rawEx));
      if (matched.length === 0) continue;
      const distinctIds = [...new Set(matched.map((r) => r.id))];
      if (distinctIds.length > 1) {
        throw new Error('forget_memory.excludeIds 无效：存在前缀命中多条记忆，请传完整 ID');
      }
      if (!seenEx.has(distinctIds[0])) {
        seenEx.add(distinctIds[0]);
        cleanExcludeIds.push(distinctIds[0]);
      }
    }

    const chain = collectSupersededChain(rowsForChain, [target.record.id], {
      cascadeSuperseded,
      excludeIds: cleanExcludeIds,
    });
    const toDreamChainItem = (r) => ({
      id: r.id,
      workspace: r.workspace || 'global',
      summary: r.summary || '',
    });
    const willResurface = chain.resurfaced.map(toDreamChainItem);
    const willCascade = cascadeSuperseded ? chain.cascaded.map(toDreamChainItem) : [];
    const skippedExcluded = cascadeSuperseded ? chain.skippedExcluded.map(toDreamChainItem) : [];

    before = {
      id: target.record.id,
      workspace,
      summary: target.record.summary,
      willResurface,
      ...(cascadeSuperseded ? { willCascade } : {}),
      ...(skippedExcluded.length > 0 ? { skippedExcluded } : {}),
    };
    cleanPayload = {
      targetId: target.record.id,
      reason: String(payload.reason || reason).trim(),
      ...(cascadeSuperseded ? { cascadeSuperseded: true } : {}),
      ...(cleanExcludeIds.length > 0 ? { excludeIds: cleanExcludeIds } : {}),
    };
    if (!title) {
      title = `软隐藏过时/冗余记忆 ${target.record.id}`;
    }
    if (cascadeSuperseded && willCascade.length > 0 && !title.includes('连带隐藏')) {
      title += `（连带隐藏 ${willCascade.length} 条旧替代记录）`;
    }
    if (!cascadeSuperseded && willResurface.length > 0 && !title.includes('会重浮')) {
      title += `（⚠️ 会重浮 ${willResurface.length} 条旧记录）`;
    } else if (cascadeSuperseded && willResurface.length > 0 && !title.includes('重浮')) {
      title += `（⚠️ 保底重浮 ${willResurface.length} 条旧记录）`;
    }
  } else if (kind === 'update_project') {
    const ws = String(payload.workspace || raw.workspace || '').trim();
    if (!ws) throw new Error('update_project 必须指定 payload.workspace');
    const existing = projectsMap.get(ws.toLowerCase());
    if (!existing) throw new Error(`项目地图中未找到工作区：${ws}`);
    const nextSummary = String(payload.summary || '').trim();
    if (!nextSummary) throw new Error('update_project 必须提供 payload.summary');
    const nextDetail = String(payload.detail ?? existing.detail ?? '').trim();
    if (nextDetail.length > MAX_PROJECT_DETAIL_CHARS) {
      throw new Error(`项目细节超过建议上限（${nextDetail.length} > ${MAX_PROJECT_DETAIL_CHARS} 字）`);
    }
    workspace = existing.workspace;
    before = {
      workspace: existing.workspace,
      summary: existing.summary,
      detail: existing.detail,
    };
    cleanPayload = {
      workspace: existing.workspace,
      summary: nextSummary,
      detail: nextDetail,
      workspacePath: existing.workspacePath || '',
    };
    if (!title) {
      title = `更新项目地图 [${existing.workspace}]`;
    }
  } else if (kind === 'fix_topic') {
    const name = String(payload.name || '').trim();
    if (!name) throw new Error('fix_topic 必须指定 payload.name');
    const content = String(payload.content || '').trim();
    if (!content) throw new Error('fix_topic 必须提供 payload.content');
    const mode = payload.mode === 'append' ? 'append' : 'replace';
    const existingTopic = readTopic(dataDir, name);
    const hasExisting = Boolean(existingTopic?.found && existingTopic.topic);
    before = hasExisting
      ? {
          exists: true,
          slug: existingTopic.topic.slug,
          title: existingTopic.topic.title,
          workspaces: existingTopic.topic.workspaces,
          bodyPreview: existingTopic.topic.body.slice(0, 300),
        }
      : { exists: false, name };
    cleanPayload = {
      name,
      content,
      mode,
      ...(Array.isArray(payload.aliases) ? { aliases: payload.aliases.map((a) => String(a).trim()).filter(Boolean) } : {}),
      ...(Array.isArray(payload.workspaces) ? { workspaces: payload.workspaces.map((w) => String(w).trim()).filter(Boolean) } : {}),
      ...(typeof payload.pin === 'boolean' ? { pin: payload.pin } : {}),
    };
    if (!title) {
      title = `${hasExisting ? '修复' : '新建'}跨区主题 [[${name}]]`;
    }
  }

  return redactFields({
    id: generateProposalId(now),
    kind,
    status: 'pending',
    title,
    reason,
    workspace,
    ...(queueItemId ? { queueItemId } : {}),
    createdAt: nowIso,
    before,
    payload: cleanPayload,
  });
}

/**
 * 提交一批结构化清醒梦优化提案（严格仅写 dream-proposals.json 草案，绝不修改正式账本）。
 * @param {string} [dataDir]
 * @param {Array<object>} rawProposals
 * @param {{ now?: Date|string|number }} [opts]
 */
export function proposeDreamActions(dataDir = getDataDir(), rawProposals = [], opts = {}) {
  if (!Array.isArray(rawProposals) || rawProposals.length === 0) {
    throw new Error('请至少提供 1 条优化提案');
  }
  if (rawProposals.length > 20) {
    throw new Error('单次最多提交 20 条清醒梦提案');
  }
  ensureStore(dataDir);
  const now = opts.now ? new Date(opts.now) : new Date();
  const nowIso = formatLocalISO(Number.isFinite(now.getTime()) ? now : new Date());

  const activeMemories = getActiveMemories(dataDir);
  const { rows: allRows } = readAllMemoriesWithStats(dataDir);
  const projects = parseProjects(readProjects(dataDir));
  const projectsMap = new Map(projects.map((p) => [p.workspace.toLowerCase(), p]));

  const created = rawProposals.map((raw) =>
    buildValidatedProposal(dataDir, raw, { activeMemories, allRows, projectsMap, now, nowIso })
  );

  const savedStore = withFileLock(dataDir, () => {
    const store = readDreamProposals(dataDir);
    const incomingQueueIds = new Set(created.map((c) => c.queueItemId).filter(Boolean));
    const proposals = store.proposals.map((existing) => {
      if (existing.status === 'pending' && existing.queueItemId && incomingQueueIds.has(existing.queueItemId)) {
        return {
          ...existing,
          status: 'rejected',
          rejectedAt: nowIso,
          rejectedReason: '已被更新的同源提案替代',
        };
      }
      return existing;
    });
    proposals.push(...created);
    return writeDreamProposalsUnlocked(dataDir, { updatedAt: nowIso, proposals });
  });

  return {
    ok: true,
    created,
    pendingCount: savedStore.proposals.filter((p) => p.status === 'pending').length,
  };
}

/**
 * 驳回指定待审提案。
 * @param {string} [dataDir]
 * @param {string[]} proposalIds
 * @param {{ reason?: string, now?: Date|string|number }} [opts]
 */
export function rejectDreamProposals(dataDir = getDataDir(), proposalIds = [], opts = {}) {
  const idSet = new Set((Array.isArray(proposalIds) ? proposalIds : []).map((x) => String(x || '').trim()).filter(Boolean));
  if (idSet.size === 0) {
    throw new Error('请指定要驳回的提案 ID');
  }
  const now = opts.now ? new Date(opts.now) : new Date();
  const nowIso = formatLocalISO(Number.isFinite(now.getTime()) ? now : new Date());
  const reason = String(opts.reason || '').trim() || '用户驳回';

  const rejectedIds = [];
  const savedStore = withFileLock(dataDir, () => {
    const store = readDreamProposals(dataDir);
    const proposals = store.proposals.map((p) => {
      if (p.status === 'pending' && idSet.has(p.id)) {
        rejectedIds.push(p.id);
        return { ...p, status: 'rejected', rejectedAt: nowIso, rejectedReason: reason };
      }
      return p;
    });
    return writeDreamProposalsUnlocked(dataDir, { updatedAt: nowIso, proposals });
  });

  return {
    ok: true,
    rejectedIds,
    pendingCount: savedStore.proposals.filter((p) => p.status === 'pending').length,
  };
}

/**
 * 落盘前创建账本关键文件回滚快照（projects.md、preferences.md、memories.jsonl、memories/*.jsonl、topics/*.md）。
 */
function createDreamSnapshot(dataDir, proposalIds, now) {
  // 先在锁外获取本机设备 ID，避免与 getDeviceId 内部目录锁重入冲突
  const deviceId = getDeviceId(dataDir);
  const ownShardRel = path.relative(dataDir, getDeviceShardPath(dataDir, deviceId)).split(path.sep);

  return withFileLock(dataDir, () => {
    const snapId = generateSnapshotId(now);
    const snapRoot = checkedPath(dataDir, SNAPSHOTS_DIR);
    fs.mkdirSync(snapRoot, { recursive: true, mode: 0o700 });
    const snapDir = checkedPath(dataDir, SNAPSHOTS_DIR, snapId);
    fs.mkdirSync(snapDir, { recursive: true, mode: 0o700 });
    const filesDir = checkedPath(dataDir, SNAPSHOTS_DIR, snapId, 'files');
    fs.mkdirSync(filesDir, { recursive: true, mode: 0o700 });

    const targets = [];
    const addTarget = (relParts) => {
      const full = checkedPath(dataDir, ...relParts);
      const st = fs.lstatSync(full, { throwIfNoEntry: false });
      if (st && (st.isSymbolicLink() || !st.isFile())) {
        throw new Error(`快照拒绝访问非普通文件：${relParts.join('/')}`);
      }
      targets.push({ relPath: relParts.join('/'), full, existed: Boolean(st) });
    };

    addTarget(['projects.md']);
    addTarget(['preferences.md']);
    addTarget(['memories.jsonl']);

    // 当前本机分片（即使尚未存在也记录 existed: false，回滚时可准确还原）
    const seenRel = new Set(targets.map((t) => t.relPath));

    const memDir = checkedPath(dataDir, 'memories');
    if (fs.existsSync(memDir)) {
      for (const entry of fs.readdirSync(memDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.jsonl')) continue;
        const rel = `memories/${entry.name}`;
        if (!seenRel.has(rel)) {
          addTarget(['memories', entry.name]);
          seenRel.add(rel);
        }
      }
    }
    const ownShardKey = ownShardRel.join('/');
    if (!seenRel.has(ownShardKey)) {
      addTarget(ownShardRel);
      seenRel.add(ownShardKey);
    }

    const topicsDir = checkedPath(dataDir, 'topics');
    const existingTopics = [];
    if (fs.existsSync(topicsDir)) {
      for (const entry of fs.readdirSync(topicsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
        existingTopics.push(entry.name);
        addTarget(['topics', entry.name]);
      }
    }

    const manifestFiles = [];
    for (let idx = 0; idx < targets.length; idx++) {
      const item = targets[idx];
      if (!item.existed) {
        manifestFiles.push({ relPath: item.relPath, existed: false, backupName: '', sha256: '' });
        continue;
      }
      const buf = fs.readFileSync(item.full);
      const backupName = `f-${String(idx).padStart(3, '0')}.dat`;
      const dest = ordinaryFile(checkedPath(dataDir, SNAPSHOTS_DIR, snapId, 'files', backupName));
      fs.writeFileSync(dest, buf, { mode: 0o600 });
      manifestFiles.push({
        relPath: item.relPath,
        existed: true,
        backupName,
        sha256: sha256Buffer(buf),
        sizeBytes: buf.length,
      });
    }

    const manifest = {
      schemaVersion: 1,
      id: snapId,
      createdAt: formatLocalISO(now),
      proposalIds: [...proposalIds],
      existingTopics,
      files: manifestFiles,
      rolledBackAt: '',
    };
    const manifestPath = ordinaryFile(checkedPath(dataDir, SNAPSHOTS_DIR, snapId, 'manifest.json'));
    atomicWriteFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');

    // 轮转保留最近 MAX_SNAPSHOTS 份快照
    const dirs = fs
      .readdirSync(snapRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && SNAPSHOT_ID_RE.test(d.name))
      .map((d) => d.name)
      .sort((a, b) => a.localeCompare(b));
    while (dirs.length > MAX_SNAPSHOTS) {
      const oldest = dirs.shift();
      try {
        fs.rmSync(checkedPath(dataDir, SNAPSHOTS_DIR, oldest), { recursive: true, force: true });
      } catch {
        // 清理最老快照失败不阻断本次执行
      }
    }

    return manifest;
  });
}

function executeSingleProposal(dataDir, proposal) {
  const { kind, payload } = proposal;
  if (kind === 'sink_project_detail') {
    const addedIds = [];
    for (const m of payload.memories || []) {
      const r = addMemory(dataDir, {
        workspace: payload.workspace,
        summary: m.summary,
        detail: m.detail || '',
        category: m.category || 'lesson',
        tags: m.tags || [],
      });
      addedIds.push(r.record.id);
    }
    const projRes = upsertProject(dataDir, {
      workspace: payload.workspace,
      summary: payload.summary,
      detail: payload.detail,
      workspacePath: payload.workspacePath || '',
    });
    return { addedMemoryIds: addedIds, updatedProject: projRes.workspace };
  }

  if (kind === 'merge_memory') {
    const merged = addMemory(dataDir, {
      workspace: payload.workspace,
      summary: payload.keepSummary,
      detail: payload.keepDetail || '',
      category: payload.category || 'lesson',
      tags: payload.tags || [],
      supersedes: payload.supersedesId,
    });
    const forgottenIds = [];
    for (const fid of payload.forgetIds || []) {
      const fRes = forgetMemory(dataDir, { id: fid, reason: payload.reason || '清醒梦合并去重' });
      if (fRes.ok) forgottenIds.push(fid);
    }
    return { newMemoryId: merged.record.id, supersededId: payload.supersedesId, forgottenIds };
  }

  if (kind === 'trim_summary') {
    const res = addMemory(dataDir, {
      workspace: payload.workspace,
      summary: payload.newSummary,
      detail: payload.newDetail || '',
      category: payload.category || 'lesson',
      tags: payload.tags || [],
      supersedes: payload.targetId,
    });
    return { newMemoryId: res.record.id, supersededId: payload.targetId };
  }

  if (kind === 'forget_memory') {
    const res = forgetMemory(dataDir, {
      id: payload.targetId,
      reason: payload.reason || '清醒梦整理隐藏',
      cascadeSuperseded: Boolean(payload.cascadeSuperseded),
      excludeIds: Array.isArray(payload.excludeIds) ? payload.excludeIds : [],
    });
    if (!res.ok) throw new Error(res.error || '遗忘操作失败');
    return {
      forgottenId: payload.targetId,
      cascadedCount: Array.isArray(res.cascadedIds) ? res.cascadedIds.length : 0,
      cascadedIds: res.cascadedIds || [],
      skippedExcludedIds: res.skippedExcludedIds || [],
      resurfacedCount: Array.isArray(res.resurfacedSuperseded) ? res.resurfacedSuperseded.length : 0,
    };
  }

  if (kind === 'update_project') {
    const res = upsertProject(dataDir, {
      workspace: payload.workspace,
      summary: payload.summary,
      detail: payload.detail || '',
      workspacePath: payload.workspacePath || '',
    });
    return { updatedProject: res.workspace };
  }

  if (kind === 'fix_topic') {
    const res = writeTopic(dataDir, {
      name: payload.name,
      content: payload.content,
      mode: payload.mode || 'replace',
      ...(payload.aliases ? { aliases: payload.aliases } : {}),
      ...(payload.workspaces ? { workspaces: payload.workspaces } : {}),
      ...(typeof payload.pin === 'boolean' ? { pin: payload.pin } : {}),
    });
    return { topicSlug: res.slug, created: !proposal.before?.exists };
  }

  throw new Error(`未知的提案类型：${kind}`);
}

/**
 * 经用户确认后批准落盘指定待审提案（落盘前强制建快照，支持一键回滚）。
 * @param {string} [dataDir]
 * @param {{ proposalIds?: string[], applyAll?: boolean, now?: Date|string|number }} [opts]
 */
export function applyDreamProposals(dataDir = getDataDir(), opts = {}) {
  ensureStore(dataDir);
  const now = opts.now ? new Date(opts.now) : new Date();
  const nowIso = formatLocalISO(Number.isFinite(now.getTime()) ? now : new Date());

  const store = readDreamProposals(dataDir);
  const requestedIds = new Set(
    (Array.isArray(opts.proposalIds) ? opts.proposalIds : [])
      .map((x) => String(x || '').trim())
      .filter((id) => PROPOSAL_ID_RE.test(id))
  );

  if (!opts.applyAll && requestedIds.size === 0) {
    throw new Error('请显式指定要批准的 proposalIds 或传 applyAll=true');
  }

  const targets = store.proposals.filter(
    (p) => p.status === 'pending' && (opts.applyAll || requestedIds.has(p.id))
  );
  if (targets.length === 0) {
    return {
      ok: false,
      error: '没有匹配的可执行待审提案（可能已处理或不存在）',
      applied: [],
      failed: [],
    };
  }

  // 落盘前强制建立回滚快照
  const snapshot = createDreamSnapshot(
    dataDir,
    targets.map((t) => t.id),
    now
  );

  const applied = [];
  const failed = [];
  const createdTopicFiles = [];

  for (const proposal of targets) {
    try {
      const result = executeSingleProposal(dataDir, proposal);
      if (proposal.kind === 'fix_topic' && result.created && result.topicSlug) {
        createdTopicFiles.push(`topics/${result.topicSlug}.md`);
      }
      applied.push({ id: proposal.id, kind: proposal.kind, title: proposal.title, result });
    } catch (err) {
      failed.push({ id: proposal.id, kind: proposal.kind, error: err?.message || '执行失败' });
    }
  }

  // 若新建了主题页，补充记录到快照 manifest 供回滚清理
  if (createdTopicFiles.length > 0) {
    withFileLock(dataDir, () => {
      const manifestPath = ordinaryFile(checkedPath(dataDir, SNAPSHOTS_DIR, snapshot.id, 'manifest.json'));
      const cur = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      cur.createdFiles = createdTopicFiles;
      atomicWriteFile(manifestPath, JSON.stringify(cur, null, 2) + '\n');
    });
  }

  const appliedMap = new Map(applied.map((a) => [a.id, a]));
  const failedMap = new Map(failed.map((f) => [f.id, f]));

  withFileLock(dataDir, () => {
    const latest = readDreamProposals(dataDir);
    const nextProposals = latest.proposals.map((p) => {
      if (appliedMap.has(p.id)) {
        return {
          ...p,
          status: 'applied',
          appliedAt: nowIso,
          snapshotId: snapshot.id,
          appliedResult: appliedMap.get(p.id).result,
        };
      }
      if (failedMap.has(p.id)) {
        return {
          ...p,
          lastError: failedMap.get(p.id).error,
          lastAttemptAt: nowIso,
        };
      }
      return p;
    });
    writeDreamProposalsUnlocked(dataDir, { updatedAt: nowIso, proposals: nextProposals });
  });

  // 落盘后重跑只读体检并同步更新待办队列与最近人工整理时间
  const auditReport = auditMemories(dataDir, { now });
  syncDreamQueueFromAudit(dataDir, auditReport, now);
  if (applied.length > 0) {
    markAuditCompleted(dataDir, now);
  }

  return {
    ok: failed.length === 0,
    snapshotId: snapshot.id,
    applied,
    failed,
    auditSummary: auditReport.summary,
  };
}

/**
 * 按快照 ID（省略时默认最近一次未回滚快照）校验 SHA-256 并原子回滚清醒梦改动。
 * @param {string} [dataDir]
 * @param {{ snapshotId?: string, now?: Date|string|number }} [opts]
 */
export function rollbackDreamSnapshot(dataDir = getDataDir(), opts = {}) {
  ensureStore(dataDir);
  const now = opts.now ? new Date(opts.now) : new Date();
  const nowIso = formatLocalISO(Number.isFinite(now.getTime()) ? now : new Date());

  let snapId = String(opts.snapshotId || '').trim();
  if (!snapId) {
    const latest = listDreamSnapshots(dataDir).find((s) => !s.rolledBackAt);
    if (!latest) {
      throw new Error('当前没有可回滚的清醒梦快照');
    }
    snapId = latest.id;
  }
  if (!SNAPSHOT_ID_RE.test(snapId)) {
    throw new Error(`非法的快照 ID：${snapId}`);
  }

  const restoredFiles = [];
  const removedCreatedFiles = [];

  const manifest = withFileLock(dataDir, () => {
    const manifestPath = ordinaryFile(checkedPath(dataDir, SNAPSHOTS_DIR, snapId, 'manifest.json'));
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`未找到清醒梦快照：${snapId}`);
    }
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed || parsed.id !== snapId || !Array.isArray(parsed.files)) {
      throw new Error('快照清单格式损坏，已中止回滚');
    }

    // 第一阶段：先校验全部待恢复文件的 SHA-256 与路径合法性，确保全有或全无
    const verified = [];
    for (const entry of parsed.files) {
      const parts = String(entry.relPath || '').split('/').filter(Boolean);
      if (parts.length === 0) throw new Error('快照清单含非法文件路径');
      const targetPath = ordinaryFile(checkedPath(dataDir, ...parts));
      if (!entry.existed) {
        verified.push({ relPath: entry.relPath, targetPath, existed: false, buf: null });
        continue;
      }
      const backupPath = ordinaryFile(checkedPath(dataDir, SNAPSHOTS_DIR, snapId, 'files', entry.backupName));
      if (!fs.existsSync(backupPath)) {
        throw new Error(`快照文件缺失：${entry.backupName}，已中止回滚`);
      }
      const buf = fs.readFileSync(backupPath);
      if (sha256Buffer(buf) !== entry.sha256) {
        throw new Error(`快照文件校验和不一致：${entry.relPath}，已中止回滚`);
      }
      verified.push({ relPath: entry.relPath, targetPath, existed: true, buf });
    }

    // 第二阶段：原子写回全部文件
    for (const item of verified) {
      if (item.existed) {
        fs.mkdirSync(path.dirname(item.targetPath), { recursive: true });
        atomicWriteFile(item.targetPath, item.buf);
        restoredFiles.push(item.relPath);
      } else if (fs.existsSync(item.targetPath)) {
        fs.unlinkSync(item.targetPath);
        removedCreatedFiles.push(item.relPath);
      }
    }

    // 清理本次提案新建的主题页
    for (const createdRel of Array.isArray(parsed.createdFiles) ? parsed.createdFiles : []) {
      const parts = String(createdRel || '').split('/').filter(Boolean);
      if (parts.length !== 2 || parts[0] !== 'topics' || !parts[1].endsWith('.md')) continue;
      const target = ordinaryFile(checkedPath(dataDir, ...parts));
      if (fs.existsSync(target)) {
        fs.unlinkSync(target);
        removedCreatedFiles.push(createdRel);
      }
    }

    // 标记快照已回滚
    parsed.rolledBackAt = nowIso;
    atomicWriteFile(manifestPath, JSON.stringify(parsed, null, 2) + '\n');

    // 将该快照关联的已落盘提案标为 rolled_back
    const store = readDreamProposals(dataDir);
    const nextProposals = store.proposals.map((p) => {
      if (p.snapshotId === snapId && p.status === 'applied') {
        return { ...p, status: 'rolled_back', rolledBackAt: nowIso };
      }
      return p;
    });
    writeDreamProposalsUnlocked(dataDir, { updatedAt: nowIso, proposals: nextProposals });

    return parsed;
  });

  // 回滚后刷新只读体检与待办队列
  const auditReport = auditMemories(dataDir, { now });
  syncDreamQueueFromAudit(dataDir, auditReport, now);

  return {
    ok: true,
    snapshotId: snapId,
    rolledBackAt: nowIso,
    proposalIds: manifest.proposalIds || [],
    restoredFiles,
    removedCreatedFiles,
    auditSummary: auditReport.summary,
  };
}

/**
 * 格式化清醒梦状态摘要为通俗 Markdown（供 memory_dream(action="status") 输出）。
 */
export function formatDreamStatusMarkdown(status) {
  const m = status.maintenance || {};
  const q = status.queue || { items: [] };
  const activeQueue = (q.items || []).filter((item) => !item.dismissed);
  const pendingProposals = (status.proposals || []).filter((p) => p.status === 'pending');
  const lines = [];

  lines.push('### 哈基秘书 · 清醒梦定期优化状态');
  lines.push('');
  lines.push('#### 1. 零 LLM 机械保洁');
  lines.push(
    `- 定期周期：每 **${m.config?.intervalDays ?? 7}** 天（随 \`auto-backup\` 自动联动，当前状态：${m.schedule?.due ? '已到期待跑' : `正常，已过 ${m.schedule?.elapsedDays ?? 0} 天`}）`
  );
  lines.push(`- 最近保洁：${m.lastMaintenanceAt || '尚未运行'}`);
  if (m.lastSummary) {
    const s = m.lastSummary;
    lines.push(
      `- 上次结果：清理 .bak ${s.removedBakCount} 个 / .tmp ${s.removedTmpCount} 个，轮转日志 ${s.rotatedLogCount} 个，隔离坏行 ${s.quarantinedSessionBadLines} 条，修剪过期会话守卫 ${s.prunedConvGuards} 条`
    );
  }

  lines.push('');
  lines.push(`#### 2. 语义待办清单（活跃 ${activeQueue.length} / 总计 ${(q.items || []).length}）`);
  if (activeQueue.length === 0) {
    lines.push('- 当前无语义待办，账本结构清爽。');
  } else {
    for (const item of activeQueue.slice(0, 10)) {
      lines.push(`- [${item.kind}] \`${item.id}\` — ${item.title}（建议：${item.suggestedAction}）`);
    }
  }

  lines.push('');
  lines.push(`#### 3. 待审优化提案（${pendingProposals.length} 条）`);
  if (pendingProposals.length === 0) {
    lines.push('- 暂无待确认提案。可结合上述待办调用 `memory_dream(action="propose", proposals=[...])` 起草提案。');
  } else {
    for (const p of pendingProposals) {
      lines.push(`- \`${p.id}\` [${p.kind}] ${p.title} — 理由：${p.reason}`);
    }
  }

  if (status.latestRollbackableSnapshot) {
    const snap = status.latestRollbackableSnapshot;
    lines.push('');
    lines.push(`- 可回滚快照：最近一次为 \`${snap.id}\`（${snap.createdAt}，共 ${snap.proposalIds.length} 条提案），支持随时回滚。`);
  }

  return lines.join('\n');
}
