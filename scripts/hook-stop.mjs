import { ensureStore, getDataDir, upsertSession } from '../lib/store.mjs';
import { detectWorkspace } from '../lib/workspace.mjs';
import { finishHook, readHookStdin } from '../lib/hook-io.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1500);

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

    finishHook({});
  } catch (err) {
    process.stderr.write(`[agy-memory:Stop] ${err?.message || err}\n`);
    finishHook({});
  }
}

main();
