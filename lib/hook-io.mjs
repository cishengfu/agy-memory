import { redactFields } from './redact.mjs';

/**
 * Hook 进程公共 IO：解析完整 JSON 即返回（不依赖宿主关闭 stdin），输出后主动释放 stdin 避免进程挂起。
 */

/**
 * 安全解析为普通对象，失败返回 {}。
 * @param {string} raw
 * @returns {object}
 */
function parsePayload(raw) {
  if (!raw || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * 读取 hook stdin 载荷：每个 chunk 后尝试解析，一旦得到完整 JSON 对象立即返回。
 * @param {number} [timeoutMs]
 * @returns {Promise<object>}
 */
export function readHookStdin(timeoutMs = 1200) {
  return new Promise((resolve) => {
    let bytes = 0;
    let data = '';
    let settled = false;
    const finish = (value = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.off('data', onData);
      process.stdin.off('end', onEnd);
      process.stdin.off('error', onError);
      process.stdin.pause();
      resolve(value);
    };
    const onData = chunk => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) return finish();
      data += chunk;
      if (!/[}\]]\s*$/.test(chunk)) return;
      try {
        const value = JSON.parse(data);
        finish(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
      } catch {
        // Wait for the rest of the object or the deadline.
      }
    };
    const onEnd = () => finish(parsePayload(data));
    const onError = () => finish();
    const timer = setTimeout(onEnd, timeoutMs);
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('error', onError);
      process.stdin.on('end', onEnd);
      process.stdin.on('data', onData);
    } catch {
      finish();
    }
  });
}

/**
 * 输出 hook 结果并释放 stdin，保证宿主不关闭 stdin 时进程也能自然退出。
 * @param {object} outputObj
 */
export function finishHook(outputObj) {
  process.stdout.write(JSON.stringify(redactFields(outputObj ?? {})));
  try {
    process.stdin.pause();
    process.stdin.destroy();
  } catch {
    // 忽略释放失败
  }
}