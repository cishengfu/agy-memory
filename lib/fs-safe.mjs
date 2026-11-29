import fs from 'node:fs';
import path from 'node:path';

const reserved = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i;

function checkName(name) {
  if (!name || name === '.' || name === '..' || /[<>:"|?*\x00-\x1f]|[. ]$/.test(name) || reserved.test(name)) {
    throw new Error('路径中含有不安全的文件名');
  }
}

// Inspect each existing component before inspecting its descendants, including
// dangling links which existsSync would report as missing.
export function checkedPath(root, ...parts) {
  if (typeof root !== 'string' || !root || /^[\\/]{2}[?.][\\/]|^[\\/]\?\?[\\/]/.test(root) ||
      /^[A-Za-z]:(?![\\/])/.test(root) || root.split(/[\\/]/).includes('..') ||
      (process.platform !== 'win32' && path.win32.isAbsolute(root) && !path.isAbsolute(root))) {
    throw new Error('需要有效的普通本地路径');
  }
  const base = path.resolve(root);
  const segments = [];
  for (const part of parts) {
    if (typeof part !== 'string' || path.win32.isAbsolute(part) || path.posix.isAbsolute(part)) {
      throw new Error('路径必须位于选定目录中');
    }
    if (!part) continue;
    for (const segment of part.split(/[\\/]/)) {
      checkName(segment);
      segments.push(segment);
    }
  }
  const target = path.join(base, ...segments);
  const volume = path.parse(target).root;
  const names = target.slice(volume.length).split(path.sep).filter(Boolean);
  const rootNames = names.length - segments.length;
  if (process.platform === 'win32') names.forEach(checkName);
  let current = volume;
  for (const [index, name] of names.entries()) {
    current = path.join(current, name);
    let stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) return path.join(current, ...names.slice(index + 1));
    if (stat.isSymbolicLink()) {
      // Apple's system-managed /var and /tmp aliases are used by os.tmpdir().
      if (process.platform === 'darwin' && ['/var', '/tmp'].includes(current) &&
          fs.realpathSync(current) === '/private' + current) {
        stat = fs.statSync(current);
      } else {
        throw new Error('拒绝访问符号链接或目录联接');
      }
    }
    if (process.platform === 'win32' && /~\d/.test(name)) {
      const full = fs.realpathSync.native(current);
      if (index >= rootNames && path.basename(full).toLowerCase() !== name.toLowerCase()) {
        throw new Error('拒绝使用目录成员的短名称别名');
      }
      current = full;
    }
    if (index < names.length - 1 && !stat.isDirectory()) throw new Error('路径祖先不是普通目录');
  }
  return current;
}

export function ordinaryFile(file) {
  const full = checkedPath(path.dirname(file), path.basename(file));
  const stat = fs.lstatSync(full, { throwIfNoEntry: false });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) throw new Error('需要普通、无其他硬链接的文件');
  return full;
}
