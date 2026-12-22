import { evaluatePreInvocation } from '../lib/compact.mjs';
import { ensureStore, getDataDir } from '../lib/store.mjs';
import { finishHook, readHookStdin } from '../lib/hook-io.mjs';
import { getSessionPrivacy, isEnvIncognito } from '../lib/session-privacy.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1200);

    if (isEnvIncognito()) {
      finishHook({});
      return;
    }

    if (!payload.conversationId) {
      finishHook({});
      return;
    }

    const dataDir = getDataDir();
    if (getSessionPrivacy(dataDir, payload.conversationId).skipInject) {
      finishHook({});
      return;
    }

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
  } catch {
    process.stderr.write(`[agy-memory:PreInvocation] 处理失败\n`);
    finishHook({});
  }
}

main();