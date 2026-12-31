#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkedPath } from '../lib/fs-safe.mjs';
import { forEachJsonlLine, syncTranscriptToL3 } from '../lib/l3.mjs';
import { redactText } from '../lib/redact.mjs';
import { getSessionPrivacy, isEnvIncognito } from '../lib/session-privacy.mjs';
import { ensureStore, getDataDir, readGuestModeState, readSessions } from '../lib/store.mjs';
import { brainDirectory, isConversationId, transcriptFile } from '../lib/transcript.mjs';
import { formatLocalISO } from '../lib/workspace.mjs';

const DATE_STR_RE = /^\d{4}-\d{2}-\d{2}$/;

function getTranscriptLatestDate(filePath) {
  let latestDate = '';
  forEachJsonlLine(filePath, (line) => {
    try {
      const row = JSON.parse(line);
      const rawTs = row?.created_at || row?.ts;
      if (!rawTs) return;
      const d = new Date(rawTs);
      if (Number.isFinite(d.getTime())) {
        const localDate = formatLocalISO(d).slice(0, 10);
        if (!latestDate || localDate > latestDate) latestDate = localDate;
      }
    } catch {
      // 忽略单行解析异常
    }
  });
  return latestDate;
}

/**
 * 将本地 brain/ 下的存量对话日志幂等补录到 L3 双册（受 l3-cursors.json 保护，可安全重复运行）。
 * @param {{
 *   dataDir?: string,
 *   brainDir?: string,
 *   l3Dir?: string,
 *   since?: string,
 *   dryRun?: boolean,
 *   convId?: string,
 *   deviceId?: string
 * }} [opts]
 */
export function backfillBrainToL3(opts = {}) {
  const dataDir = checkedPath(opts.dataDir || getDataDir());
  const brainDir = brainDirectory(opts.brainDir);
  const since = typeof opts.since === 'string' ? opts.since.trim() : '';
  if (since && !DATE_STR_RE.test(since)) {
    throw new Error('--since 需要 YYYY-MM-DD 格式日期');
  }
  const convFilter = typeof opts.convId === 'string' ? opts.convId.trim() : '';
  const dryRun = Boolean(opts.dryRun);
  const incognito = isEnvIncognito();
  const guestState = incognito ? null : readGuestModeState(dataDir);
  if (incognito || (guestState.isGuest && guestState.unknownHostIds)) {
    return {
      ok: true,
      dryRun,
      skipped: true,
      reason: incognito ? 'skip_archive' : 'guest_mode_unknown_host_boundary',
      scanned: 0,
      processed: 0,
      skippedBySince: 0,
      journalAdded: 0,
      worksAdded: 0,
    };
  }

  if (!dryRun) {
    ensureStore(dataDir);
  }

  let dirs = [];
  try {
    dirs = fs
      .readdirSync(checkedPath(brainDir), { withFileTypes: true })
      .filter((d) => d.isDirectory() && isConversationId(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return {
      ok: true,
      dryRun,
      scanned: 0,
      processed: 0,
      skippedBySince: 0,
      journalAdded: 0,
      worksAdded: 0,
    };
  }

  let sessionById = new Map();
  try {
    if (fs.existsSync(checkedPath(dataDir, 'sessions.jsonl'))) {
      for (const s of readSessions(dataDir)) {
        if (s?.conversationId) sessionById.set(s.conversationId, s);
      }
    }
  } catch {
    sessionById = new Map();
  }

  let scanned = 0;
  let processed = 0;
  let skippedBySince = 0;
  let journalAdded = 0;
  let worksAdded = 0;

  for (const cid of dirs) {
    if (convFilter && cid !== convFilter && !cid.startsWith(convFilter)) continue;
    if (guestState.isGuest && guestState.hostConversationIds.has(cid)) continue;
    if (getSessionPrivacy(dataDir, cid).skipArchive) continue;
    const candidate = path.join(brainDir, cid, '.system_generated', 'logs', 'transcript.jsonl');
    const safeTranscript = transcriptFile(candidate, brainDir, cid);
    if (!safeTranscript) continue;
    scanned += 1;

    if (since) {
      const stat = fs.statSync(safeTranscript);
      const mtimeDate = formatLocalISO(new Date(stat.mtimeMs)).slice(0, 10);
      if (mtimeDate < since) {
        const latestDate = getTranscriptLatestDate(safeTranscript);
        if (!latestDate || latestDate < since) {
          skippedBySince += 1;
          continue;
        }
      }
    }

    const meta = sessionById.get(cid);
    const res = syncTranscriptToL3(dataDir, {
      conversationId: cid,
      transcriptPath: safeTranscript,
      workspace: meta?.workspace || 'global',
      workspacePath: meta?.workspacePath || '',
      brainDir,
      l3Dir: opts.l3Dir,
      deviceId: opts.deviceId,
      dryRun,
    });
    if (res.ok && (res.journalAdded > 0 || res.worksAdded > 0)) {
      processed += 1;
      journalAdded += res.journalAdded;
      worksAdded += res.worksAdded;
    }
  }

  return {
    ok: true,
    dryRun,
    scanned,
    processed,
    skippedBySince,
    journalAdded,
    worksAdded,
  };
}

function parseCliArgs(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) flags.dataDir = argv[++i];
    else if (a === '--brain-dir' && argv[i + 1]) flags.brainDir = argv[++i];
    else if (a === '--l3-dir' && argv[i + 1]) flags.l3Dir = argv[++i];
    else if (a === '--since' && argv[i + 1]) flags.since = argv[++i];
    else if (a === '--conv' && argv[i + 1]) flags.convId = argv[++i];
    else if (a === '--device-id' && argv[i + 1]) flags.deviceId = argv[++i];
    else if (a === '--dry-run') flags.dryRun = true;
  }
  return flags;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    const flags = parseCliArgs(process.argv.slice(2));
    const res = backfillBrainToL3(flags);
    const modeLabel = res.dryRun ? '[预览 dry-run] ' : '';
    console.log(
      `${modeLabel}L3 存量回填完成：扫描会话 ${res.scanned} 个｜实际有新增 ${res.processed} 个｜` +
        `跳过早于起始日期 ${res.skippedBySince} 个｜journal +${res.journalAdded} 条｜works +${res.worksAdded} 条`
    );
  } catch (err) {
    console.error('[agy-memory:l3-backfill] ' + redactText(err?.message || '回填失败'));
    process.exit(1);
  }
}
