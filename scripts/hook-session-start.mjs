import { ensureStore, getDataDir, markOnboardingShown, readState } from '../lib/store.mjs';
import { buildSessionStartContext } from '../lib/inject.mjs';

/**
 * 从 stdin 安全读取全部文本（避免阻塞或解析异常）。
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
    const state = readState(dataDir);
    const shouldOnboard = state.onboardingShown === false;

    const contextText = buildSessionStartContext(dataDir, {
      conversationId: payload.conversationId,
      workspacePaths: payload.workspacePaths,
      cwd: payload.cwd,
      includeOnboarding: shouldOnboard,
    });

    if (contextText) {
      if (shouldOnboard) {
        markOnboardingShown(dataDir);
      }
      process.stdout.write(
        JSON.stringify({
          injectSteps: [
            {
              systemMessage: {
                systemMessage: contextText,
              },
            },
          ],
        })
      );
    } else {
      process.stdout.write('{}');
    }
  } catch (err) {
    process.stderr.write(`[agy-memory:SessionStart] ${err?.message || err}\n`);
    process.stdout.write('{}');
  }
}

main();
