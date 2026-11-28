import { evaluatePreInvocation } from '../lib/compact.mjs';
import { ensureStore, getDataDir } from '../lib/store.mjs';
import { finishHook, readHookStdin } from '../lib/hook-io.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1200);

    if (!payload.conversationId) {
      finishHook({});
      return;
    }

    const dataDir = getDataDir();
    ensureStore(dataDir);

    const decision = evaluatePreInvocation(dataDir, payload);
    if (decision.shouldReinject && decision.contextText) {
      finishHook({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: decision.contextText,
            },
          },
        ],
      });
    } else {
      finishHook({});
    }
  } catch (err) {
    process.stderr.write(`[agy-memory:PreInvocation] ${err?.message || err}\n`);
    finishHook({});
  }
}

main();
