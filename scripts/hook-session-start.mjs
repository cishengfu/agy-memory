import { ensureStore, getDataDir, markOnboardingShown, readState } from '../lib/store.mjs';
import { buildSessionStartContext } from '../lib/inject.mjs';
import { finishHook, readHookStdin } from '../lib/hook-io.mjs';
import { getSessionPrivacy, isEnvIncognito } from '../lib/session-privacy.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1500);

    if (isEnvIncognito()) {
      finishHook({});
      return;
    }

    const dataDir = getDataDir();
    if (getSessionPrivacy(dataDir, payload.conversationId).skipInject) {
      finishHook({});
      return;
    }

    ensureStore(dataDir);
    const state = readState(dataDir);
    const shouldOnboard = state.onboardingShown === false;

    const contextText = buildSessionStartContext(dataDir, {
      conversationId: payload.conversationId,
      workspacePaths: payload.workspacePaths,
      cwd: payload.cwd,
      includeOnboarding: shouldOnboard,
      includeAuditReminder: !shouldOnboard,
      state,
    });

    if (contextText) {
      if (shouldOnboard) {
        markOnboardingShown(dataDir);
      }
      finishHook({
        injectSteps: [
          {
            systemMessage: {
              systemMessage: contextText,
            },
          },
        ],
      });
    } else {
      finishHook({});
    }
  } catch {
    process.stderr.write(`[agy-memory:SessionStart] 处理失败\n`);
    finishHook({});
  }
}

main();