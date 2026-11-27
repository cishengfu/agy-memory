import { ensureStore, getDataDir, upsertSession } from '../lib/store.mjs';
import { detectWorkspace } from '../lib/workspace.mjs';

/**
 * 从 stdin 安全读取全部文本。
 * @returns {Promise<string>}
 */
async function readStdinSafe() {
  return new Promise((resolve) => {
    let data = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(data);
    };

    const timer = setTimeout(finish, 1500);
    timer.unref();

    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        data += chunk;
      });
      process.stdin.on('end', finish);
      process.stdin.on('error', finish);
    } catch {
      finish();
    }
  });
}

async function main() {
  try {
    const raw = await readStdinSafe();
    let payload = {};
    if (raw && raw.trim()) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = {};
      }
    }

    const dataDir = getDataDir();
    ensureStore(dataDir);

    if (payload.conversationId) {
      const ws = detectWorkspace({
        workspacePaths: payload.workspacePaths,
        cwd: payload.cwd,
      });
      upsertSession(dataDir, {
        conversationId: payload.conversationId,
        workspace: ws.name,
        workspacePath: ws.path,
        transcriptPath: payload.transcriptPath || '',
        lastUserInput: payload.lastUserInput || '',
      });
    }

    process.stdout.write('{}');
  } catch (err) {
    process.stderr.write(`[agy-memory:Stop] ${err?.message || err}\n`);
    process.stdout.write('{}');
  }
}

main();
