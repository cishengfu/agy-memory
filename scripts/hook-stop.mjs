import { isConversationId, resolveSessionTranscript } from '../lib/transcript.mjs';
import { ensureStore, getDataDir, isNoiseSubagentSession, readGuestModeState, upsertSession } from '../lib/store.mjs';
import { syncTranscriptToL3 } from '../lib/l3.mjs';
import { detectWorkspace } from '../lib/workspace.mjs';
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
    if (getSessionPrivacy(dataDir, payload.conversationId).skipArchive) {
      finishHook({});
      return;
    }

    const guest = readGuestModeState(dataDir);
    if (guest.isGuest && (guest.unknownHostIds || guest.hostConversationIds.has(payload.conversationId))) {
      finishHook({});
      return;
    }
    ensureStore(dataDir);

    if (isConversationId(payload.conversationId)) {
      const ws = detectWorkspace({
        workspacePaths: payload.workspacePaths,
        cwd: payload.cwd,
      });
      const safeTranscriptPath = resolveSessionTranscript(
        payload.transcriptPath,
        payload.conversationId
      );
      const isNoiseSubagent = isNoiseSubagentSession({
        lastUserInput: payload.lastUserInput || '',
        transcriptPath: safeTranscriptPath,
      });
      if (!isNoiseSubagent) {
        try {
          upsertSession(dataDir, {
            conversationId: payload.conversationId,
            workspace: ws.name,
            workspacePath: ws.path,
            transcriptPath: safeTranscriptPath,
            lastUserInput: payload.lastUserInput || '',
          });
        } catch {
          process.stderr.write('[agy-memory:Stop] 会话索引写入跳过\n');
        }
      }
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