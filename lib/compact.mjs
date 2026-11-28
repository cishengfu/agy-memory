import fs from 'node:fs';
import path from 'node:path';
import { buildCompactReinjectContext } from './inject.mjs';
import { getDataDir, readState, sanitizeUserSnippet, updateConvGuard } from './store.mjs';
import { formatLocalISO } from './workspace.mjs';

const COMPACT_SYSTEM_RE =
  /(?:conversation|context)\s+(?:has been|was)\s+compacted|compacted\s+conversation\s+summary|conversation\s+summarized/i;

/**
 * 当 AGY_MEMORY_DEBUG=1 时记录 PreInvocation 观测日志，协助采集真机 /compact 样本。
 * @param {string} dataDir
 * @param {object} entry
 */
function appendDebugLog(dataDir, entry) {
  if (process.env.AGY_MEMORY_DEBUG !== '1') return;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.appendFileSync(path.join(dataDir, 'debug.log'), JSON.stringify(entry) + '\n', 'utf8');
  } catch {
    // 观测日志绝不影响主流程
  }
}

/**
 * 只读读取 transcript.jsonl 尾部最多 maxTailBytes 字节，查找最新一条压缩/checkpoint 标记。
 * @param {string} transcriptPath
 * @param {number} [maxTailBytes]
 * @returns {string | null}
 */
export function readTranscriptTailCompactMarker(transcriptPath, maxTailBytes = 16384) {
  if (!transcriptPath || typeof transcriptPath !== 'string' || !fs.existsSync(transcriptPath)) {
    return null;
  }

  let fd;
  try {
    fd = fs.openSync(transcriptPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.size) return null;

    const readLen = Math.min(stat.size, maxTailBytes);
    const offset = stat.size - readLen;
    const buf = Buffer.allocUnsafe(readLen);
    const bytesRead = fs.readSync(fd, buf, 0, readLen, offset);
    let text = buf.subarray(0, bytesRead).toString('utf8');

    // 从文件中间切入时丢弃首行可能残缺的片段
    if (offset > 0) {
      const firstNl = text.indexOf('\n');
      if (firstNl >= 0) {
        text = text.slice(firstNl + 1);
      }
    }

    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;
      let obj;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!obj || typeof obj !== 'object') continue;

      const isCompactType = typeof obj.type === 'string' && /compact|checkpoint/i.test(obj.type);
      const isCompactSysMsg =
        obj.type === 'SYSTEM_MESSAGE' &&
        typeof obj.content === 'string' &&
        !obj.content.includes('[AGY-Memory 压缩后记忆重注') &&
        COMPACT_SYSTEM_RE.test(obj.content);

      if (isCompactType || isCompactSysMsg) {
        return `step:${obj.step_index ?? obj.created_at ?? 'unknown'}`;
      }
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭句柄异常
      }
    }
  }
}

/**
 * 评估 PreInvocation 阶段是否发生了上下文压缩；平时零注入保护 KV-Cache，仅在压缩点重注一次。
 * @param {string} [dataDir]
 * @param {{
 *   conversationId?: string,
 *   invocationNum?: number,
 *   initialNumSteps?: number,
 *   lastUserInput?: string,
 *   transcriptPath?: string,
 *   workspacePaths?: string[],
 *   cwd?: string,
 *   maxChars?: number
 * }} [payload]
 * @returns {{ shouldReinject: boolean, reason: string, contextText: string }}
 */
export function evaluatePreInvocation(dataDir = getDataDir(), payload = {}) {
  const startMs = Date.now();
  const convId = String(payload?.conversationId || '').trim();
  if (!convId) {
    return { shouldReinject: false, reason: '', contextText: '' };
  }

  const state = readState(dataDir);
  const prev = state.convGuard?.[convId] || {};
  const invocationNum = Number(payload.invocationNum) || 0;
  const rawSteps = Number(payload.initialNumSteps);
  const steps = Number.isFinite(rawSteps) && rawSteps > 0 ? rawSteps : 0;
  const cleanInput = sanitizeUserSnippet(payload.lastUserInput || '');
  const isCompactCmd = /^\/compact(?:\s|$)/i.test(cleanInput);

  const signal1 = isCompactCmd && !prev.compactInputActive;
  const signal2 =
    steps > 0 &&
    Number(prev.lastStepCount) > 0 &&
    steps < Number(prev.lastStepCount) &&
    steps !== Number(prev.lastReinjectedSteps);
  const tailMarker = readTranscriptTailCompactMarker(payload.transcriptPath);
  const signal3 = Boolean(tailMarker && tailMarker !== prev.lastCompactMarker);

  const logOutcome = (out) => {
    appendDebugLog(dataDir, {
      ts: formatLocalISO(new Date()),
      convId,
      invocationNum,
      steps,
      inputHead: cleanInput.slice(0, 60),
      tailMarker,
      shouldReinject: out.shouldReinject,
      reason: out.reason,
      ms: Date.now() - startMs,
    });
    return out;
  };

  // 首轮刚由 SessionStart 注入过，除非用户显式发 /compact 或尾部已有压缩事件，否则绝不重复注入
  if (!prev.lastSeenAt && invocationNum <= 1 && !signal1 && !signal3) {
    updateConvGuard(dataDir, convId, {
      ...(steps > 0 ? { lastStepCount: steps } : {}),
    });
    return logOutcome({ shouldReinject: false, reason: '', contextText: '' });
  }

  let reason = '';
  if (signal1) reason = 'slash-compact';
  else if (signal2) reason = 'steps-dropped';
  else if (signal3) reason = 'transcript-marker';

  if (reason) {
    const contextText = buildCompactReinjectContext(dataDir, {
      conversationId: convId,
      workspacePaths: payload.workspacePaths,
      cwd: payload.cwd,
      maxChars: payload.maxChars,
    });

    updateConvGuard(dataDir, convId, {
      ...(steps > 0 ? { lastStepCount: steps } : prev.lastStepCount ? { lastStepCount: prev.lastStepCount } : {}),
      ...(tailMarker ? { lastCompactMarker: tailMarker } : prev.lastCompactMarker ? { lastCompactMarker: prev.lastCompactMarker } : {}),
      compactInputActive: isCompactCmd ? true : false,
      ...(signal2 && steps > 0 ? { lastReinjectedSteps: steps } : {}),
      reinjectedCount: Number(prev.reinjectedCount || 0) + (contextText ? 1 : 0),
    });

    return logOutcome({
      shouldReinject: Boolean(contextText),
      reason,
      contextText,
    });
  }

  const needResetInputFlag = Boolean(prev.compactInputActive && !isCompactCmd);
  const isFirstRecord = !prev.lastSeenAt;
  const stepsGrewEnough = steps > 0 && (!prev.lastStepCount || steps - Number(prev.lastStepCount) >= 5);

  if (needResetInputFlag || isFirstRecord || stepsGrewEnough) {
    updateConvGuard(dataDir, convId, {
      ...(steps > 0 ? { lastStepCount: steps } : prev.lastStepCount ? { lastStepCount: prev.lastStepCount } : {}),
      compactInputActive: isCompactCmd ? Boolean(prev.compactInputActive) : false,
    });
  }

  return logOutcome({ shouldReinject: false, reason: '', contextText: '' });
}
