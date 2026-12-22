import fs from 'node:fs';
import path from 'node:path';
import { createGunzip } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { checkedPath, ordinaryFile } from './fs-safe.mjs';
import { redactFields } from './redact.mjs';

// Tar headers are validated before creating anything. Only directories and
// ordinary files are materialized, always under a fresh private staging root.
const utf8 = new TextDecoder('utf-8', { fatal: true });
const invalid = () => new Error('归档损坏或含不支持的记录');
const blockSize = 512;
const field = (b) => utf8.decode(b.subarray(0, b.includes(0) ? b.indexOf(0) : b.length));
function octal(b) {
  const value = field(b).trim();
  if (!/^[0-7]+$/.test(value)) throw invalid();
  const number = Number.parseInt(value, 8);
  if (!Number.isSafeInteger(number)) throw invalid();
  return number;
}

export function omittedEntry(parts, slim) {
  const names = parts.map(part => part.toLowerCase());
  return /^state\.invalid-[0-9a-f]{64}\.bak$/.test(names[0]) ||
    ['journal', 'works', 'l3-cursors.json', 'session-privacy.json', 'dream-snapshots', 'quarantine', 'dream-queue.json', 'dream-proposals.json', '.guest-l3-cache', '.guest-mode.json'].includes(names[0]) ||
    names.some(name => name === '.git' || name === '.agy-memory.lock' ||
    name.startsWith('.agy-memory.lock.') || name === '.agy-backup-owner' ||
    /^(?:\.env(?:\..*)?|\.git(?:config|modules|attributes)|\.git-credentials|\.netrc|_netrc|\.(?:ssh|aws|azure|gnupg|docker|kube))$/.test(name) ||
    name.endsWith('.tmp') || name.endsWith('.log')) ||
    (slim && ['state.json', 'sessions.jsonl'].includes(names[0]));
}

function writeAll(fd, chunk) {
  let pos = 0;
  while (pos < chunk.length) pos += fs.writeSync(fd, chunk, pos, chunk.length - pos);
}

// Filter operational metadata before writing it to disk. JSONL is processed one
// line at a time; unaffected bytes and field formatting are preserved.
function writer(parts, fd) {
  const name = parts.length === 1 ? parts[0].toLowerCase() : '';
  if (!['state.json', 'sessions.jsonl'].includes(name)) return { push: chunk => writeAll(fd, chunk), end() {} };
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let pending = '';
  function emit(text) {
    if (text.trim()) {
      let value;
      try { value = JSON.parse(text); }
      catch { throw new Error('状态或会话索引格式异常，已停止还原或打包'); }
      const filtered = redactFields(value);
      if (JSON.stringify(value) !== JSON.stringify(filtered)) text = JSON.stringify(filtered);
    }
    writeAll(fd, Buffer.from(text));
  }
  function accept(text) {
    if (name === 'state.json') { pending += text; return; }
    const lines = text.split('\n');
    for (let i = 0; i < lines.length - 1; i++) {
      emit(pending + lines[i]);
      writeAll(fd, Buffer.from('\n'));
      pending = '';
    }
    pending += lines.at(-1);
  }
  return {
    push(chunk) { accept(decoder.decode(chunk, { stream: true })); },
    end() { accept(decoder.decode()); emit(pending); },
  };
}

export function copyLedgerEntry(parts, source, out) {
  if (parts.length !== 1 || !['state.json', 'sessions.jsonl'].includes(parts[0].toLowerCase())) {
    fs.copyFileSync(source, out, fs.constants.COPYFILE_EXCL);
    return;
  }
  const input = fs.openSync(source, 'r');
  try {
    const fd = fs.openSync(out, 'wx', 0o600);
    try {
      const sink = writer(parts, fd);
      const chunk = Buffer.allocUnsafe(64 * 1024);
      for (let n; (n = fs.readSync(input, chunk, 0, chunk.length, null)) > 0;) sink.push(chunk.subarray(0, n));
      sink.end();
    } finally { fs.closeSync(fd); }
  } finally { fs.closeSync(input); }
}
function paxPath(bytes) {
  let offset = 0;
  let name;
  while (offset < bytes.length) {
    const space = bytes.indexOf(32, offset);
    if (space <= offset) throw invalid();
    const lengthText = bytes.toString('ascii', offset, space);
    if (!/^[1-9]\d*$/.test(lengthText)) throw invalid();
    const end = offset + Number(lengthText);
    if (end <= space + 2 || end > bytes.length || bytes[end - 1] !== 10) throw invalid();
    const record = utf8.decode(bytes.subarray(space + 1, end - 1));
    const equal = record.indexOf('=');
    if (equal <= 0) throw invalid();
    const key = record.slice(0, equal);
    if (key === 'path') name = record.slice(equal + 1);
    if (['linkpath','size'].includes(key) || /sparse/i.test(key)) throw invalid();
    offset = end;
  }
  return name;
}

export function archiveMember(raw, type, size) {
  if (!raw || raw.includes('\\') || path.posix.isAbsolute(raw) || path.win32.isAbsolute(raw)) throw invalid();
  const relative = raw.replace(/^(?:\.\/)+/, '').replace(/\/$/, '');
  const parts = relative === '.' || !relative ? [] : relative.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || part.includes(':') || /~\d+(?:\.|$)/.test(part))) throw invalid();
  if (type === '5' && size !== 0 || type === '0' && !parts.length) throw invalid();
  const skip = omittedEntry(parts, false);
  if (!['0', '5'].includes(type) && !(skip && ['1', '2'].includes(type))) throw invalid();
  return { parts, skip };
}

async function extract(input, root) {
  const gzip = createGunzip();
  input.on('error', err => gzip.destroy(err)).pipe(gzip);
  const chunks = gzip[Symbol.asyncIterator]();
  let pending = Buffer.alloc(0);
  async function consume(count, callback) {
    while (count > 0) {
      if (!pending.length) {
        const next = await chunks.next();
        if (next.done) throw invalid();
        pending = next.value;
      }
      const len = Math.min(count, pending.length);
      if (callback) callback(pending.subarray(0, len));
      pending = pending.subarray(len);
      count -= len;
    }
  }
  async function bytes(count) {
    const result = [];
    await consume(count, chunk => result.push(chunk));
    return Buffer.concat(result, count);
  }
  let extraPath;
  while (true) {
    const header = await bytes(blockSize);
    if (header.every(b => b === 0)) {
      if (extraPath !== undefined || !(await bytes(blockSize)).every(b => b === 0)) throw invalid();
      if (pending.some(b => b !== 0)) throw invalid();
      for await (const chunk of chunks) if (chunk.some(b => b !== 0)) throw invalid();
      break;
    }
    const checksum = octal(header.subarray(148, 156));
    const sum = header.reduce((s, b, i) => s + (i >= 148 && i < 156 ? 32 : b), 0);
    if (sum !== checksum) throw invalid();
    const type = header[156] ? String.fromCharCode(header[156]) : '0';
    const size = octal(header.subarray(124, 136));
    const padding = (blockSize - size % blockSize) % blockSize;
    if (type === 'x' || type === 'L') {
      if (extraPath !== undefined || size > 1024 * 1024) throw invalid();
      const metadata = await bytes(size);
      extraPath = type === 'x' ? paxPath(metadata) : field(metadata);
      await consume(padding);
      continue;
    }
    const prefix = header.toString('ascii', 257, 263) === 'ustar\0' ? field(header.subarray(345, 500)) : '';
    const raw = extraPath ?? ((prefix ? prefix + '/' : '') + field(header.subarray(0, 100)));
    extraPath = undefined;
    const { parts, skip } = archiveMember(raw, type, size);
    const file = checkedPath(root, ...parts);
    if (skip) {
      await consume(size);
    } else if (type === '5') {
      fs.mkdirSync(file, { recursive: true, mode: 0o700 });
    } else {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const fd = fs.openSync(ordinaryFile(file), 'wx', 0o600);
      try {
        const sink = writer(parts, fd);
        await consume(size, sink.push);
        sink.end();
      } finally { fs.closeSync(fd); }
    }
    await consume(padding);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const root = checkedPath(process.argv[2]);
    if (fs.readdirSync(root).length) throw invalid();
    await extract(process.stdin, root);
  } catch { process.exitCode = 1; }
}
