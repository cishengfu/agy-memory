import { evaluatePreInvocation } from '../lib/compact.mjs';
import { ensureStore, getDataDir } from '../lib/store.mjs';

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

    const timer = setTimeout(finish, 1200);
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

    if (!payload.conversationId) {
      process.stdout.write('{}');
      return;
    }

    const dataDir = getDataDir();
    ensureStore(dataDir);

    const decision = evaluatePreInvocation(dataDir, payload);
    if (decision.shouldReinject && decision.contextText) {
      process.stdout.write(
        JSON.stringify({
          injectSteps: [
            {
              systemMessage: {
                systemMessage: decision.contextText,
              },
            },
          ],
        })
      );
    } else {
      process.stdout.write('{}');
    }
  } catch (err) {
    process.stderr.write(`[agy-memory:PreInvocation] ${err?.message || err}\n`);
    process.stdout.write('{}');
  }
}

main();
