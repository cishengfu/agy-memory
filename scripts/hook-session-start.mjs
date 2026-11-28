import { ensureStore, getDataDir, markOnboardingShown, readState } from '../lib/store.mjs';
import { buildSessionStartContext } from '../lib/inject.mjs';
import { finishHook, readHookStdin } from '../lib/hook-io.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1500);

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
  } catch (err) {
    process.stderr.write(`[agy-memory:SessionStart] ${err?.message || err}\n`);
    finishHook({});
  }
}

main();
