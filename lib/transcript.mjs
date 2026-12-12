import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkedPath, ordinaryFile } from './fs-safe.mjs';

export function brainDirectory(override) {
  return path.resolve(override || process.env.AGY_MEMORY_BRAIN_DIR ||
    path.join(os.homedir(), '.gemini', 'antigravity', 'brain'));
}

export function isConversationId(id) {
  return typeof id === 'string' && /^[\p{L}\p{N}_-][\p{L}\p{N}_.-]*$/u.test(id) &&
    !id.endsWith('.') && !['__proto__', 'constructor', 'prototype'].includes(id);
}

// Validate the lexical layout before making any filesystem call on the candidate.
export function transcriptFile(file, root = brainDirectory(), expectedId) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || file.split(/[\\/]/).includes('..')) return '';
  const parts = path.relative(root, file).split(path.sep);
  if (parts.length !== 4 || !isConversationId(parts[0]) || (expectedId && parts[0] !== expectedId) ||
      parts[1] !== '.system_generated' || parts[2] !== 'logs' || parts[3] !== 'transcript.jsonl') return '';
  try {
    const checked = ordinaryFile(checkedPath(root, ...parts));
    return fs.existsSync(checked) ? checked : '';
  } catch {
    return '';
  }
}

// 校验并解析同会话标准 transcript.jsonl；当宿主传入 transcript_full.jsonl、失效路径或空串时，回退校验同会话标准路径。
export function resolveSessionTranscript(candidatePath, conversationId, root = brainDirectory()) {
  if (!isConversationId(conversationId)) return '';
  const candidate = typeof candidatePath === 'string' ? candidatePath.trim() : '';
  if (candidate) {
    const checked = transcriptFile(candidate, root, conversationId);
    if (checked) return checked;
  }
  const fallback = path.join(root, conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  return transcriptFile(fallback, root, conversationId);
}

// Validate the sibling transcript_full.jsonl layout for untruncated L3 archival.
export function transcriptFullFile(file, root = brainDirectory(), expectedId) {
  const checkedCompact = transcriptFile(file, root, expectedId);
  if (!checkedCompact) return '';
  const convId = path.relative(root, checkedCompact).split(path.sep)[0];
  try {
    const full = ordinaryFile(checkedPath(root, convId, '.system_generated', 'logs', 'transcript_full.jsonl'));
    const stat = fs.lstatSync(full, { throwIfNoEntry: false });
    return stat && stat.isFile() && stat.nlink === 1 ? full : '';
  } catch {
    return '';
  }
}

// Read a bounded tail from a regular file. Drop a partial first record.
export function readTranscriptTail(file, bytes, root, expectedId) {
  const checked = transcriptFile(file, root, expectedId);
  if (!checked || !Number.isSafeInteger(bytes) || bytes < 1) return '';
  let fd;
  try {
    fd = fs.openSync(checked, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
      (fs.constants.O_NONBLOCK || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1) return '';
    const length = Math.min(bytes, stat.size);
    const start = stat.size - length;
    // Include one preceding byte to tell a complete boundary line from a partial one.
    const extra = start > 0 ? 1 : 0;
    const buf = Buffer.alloc(length + extra);
    let n = 0;
    while (n < buf.length) {
      const got = fs.readSync(fd, buf, n, buf.length - n, start - extra + n);
      if (!got) break;
      n += got;
    }
    const chunk = buf.subarray(0, n);
    const cut = extra ? chunk.indexOf(10) : -1;
    if (extra && cut < 0) return '';
    return chunk.subarray(cut + 1).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
