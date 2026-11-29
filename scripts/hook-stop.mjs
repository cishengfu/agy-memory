import { isConversationId, transcriptFile } from '../lib/transcript.mjs';
import { ensureStore, getDataDir, upsertSession } from '../lib/store.mjs';
import { detectWorkspace } from '../lib/workspace.mjs';
import { finishHook, readHookStdin } from '../lib/hook-io.mjs';

async function main() {
  try {
    const payload = await readHookStdin(1500);

    const dataDir = getDataDir();
    ensureStore(dataDir);

    if (isConversationId(payload.conversationId)) {
      const ws = detectWorkspace({
        workspacePaths: payload.workspacePaths,
        cwd: payload.cwd,
      });
      upsertSession(dataDir, {
        conversationId: payload.conversationId,
        workspace: ws.name,
        workspacePath: ws.path,
        transcriptPath: transcriptFile(payload.transcriptPath, undefined, payload.conversationId),
        lastUserInput: payload.lastUserInput || '',
      });
    }

    finishHook({});
  } catch {
    process.stderr.write(`[agy-memory:Stop] 处理失败\n`);
    finishHook({});
  }
}

main();