import path from 'node:path';
import { brainDirectory, isConversationId, transcriptFile } from '../lib/transcript.mjs';
import { ensureStore, getDataDir, upsertSession } from '../lib/store.mjs';
import { syncTranscriptToL3 } from '../lib/l3.mjs';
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
      const rawTranscriptPath =
        (typeof payload.transcriptPath === 'string' && payload.transcriptPath.trim()) ||
        path.join(brainDirectory(), payload.conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      const safeTranscriptPath = transcriptFile(
        rawTranscriptPath,
        undefined,
        payload.conversationId
      );
      upsertSession(dataDir, {
        conversationId: payload.conversationId,
        workspace: ws.name,
        workspacePath: ws.path,
        transcriptPath: safeTranscriptPath,
        lastUserInput: payload.lastUserInput || '',
      });
      if (safeTranscriptPath) {
        try {
          syncTranscriptToL3(dataDir, {
            conversationId: payload.conversationId,
            transcriptPath: safeTranscriptPath,
            workspace: ws.name,
            workspacePath: ws.path,
          });
        } catch {
          process.stderr.write('[agy-memory:Stop] L3 归档跳过\n');
        }
      }
    }

    finishHook({});
  } catch {
    process.stderr.write(`[agy-memory:Stop] 处理失败\n`);
    finishHook({});
  }
}

main();