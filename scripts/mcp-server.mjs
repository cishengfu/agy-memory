#!/usr/bin/env node
import readline from 'node:readline';
import {
  addMemory,
  ensureStore,
  forgetMemory,
  getDataDir,
  upsertPreference,
  upsertProject,
} from '../lib/store.mjs';
import { recallMemories } from '../lib/recall.mjs';
import { auditMemories } from '../lib/audit.mjs';
import { detectWorkspace } from '../lib/workspace.mjs';

const SERVER_INFO = {
  name: 'agy-memory',
  version: '0.2.0',
};

const TOOLS = [
  {
    name: 'memory_remember',
    description:
      '记录跨工作区长期记忆（经验/决定/踩坑）、更新工作区项目地图或保存长期协作偏好。支持通过 supersedes 更正旧条目。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: {
          type: 'string',
          enum: ['memory', 'project', 'preference'],
          description:
            '写入目标：memory（默认，记入跨区经验/决定流）、project（按工作区原地更新项目地图）、preference（更新长期协作偏好）。',
        },
        summary: {
          type: 'string',
          description: '一句话核心结论、经验或项目当前进展（必填）。',
        },
        detail: {
          type: 'string',
          description: '可选补充细节、原因、踩坑解法或涉及文件线索。',
        },
        workspace: {
          type: 'string',
          description: '工作区短名（例如 project-alpha 或 my-workspace）；省略时尝试从 workspacePath/cwd 推断或记为 global。',
        },
        workspacePath: {
          type: 'string',
          description: '可选工作区绝对路径，用于标识来源工作区。',
        },
        category: {
          type: 'string',
          enum: ['decision', 'lesson', 'architecture', 'workflow', 'note'],
          description: '仅 kind=memory 时使用，默认为 lesson。',
        },
        tags: {
          type: 'array',
          items: { type: 'string' },
          description: '可选检索关键词标签。',
        },
        supersedes: {
          type: 'string',
          description: '可选旧记忆 ID（支持唯一前缀），用于声明本条替代/更正旧认识。',
        },
      },
      required: ['summary'],
    },
  },
  {
    name: 'memory_recall',
    description:
      '按关键词、工作区或 conversationId 检索跨工作区长期记忆、项目地图、偏好与会话索引；传 conversationId 可抽取历史会话原话证据。',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: '检索关键词（空格分词匹配）；省略则返回各账本近期条目。',
        },
        workspace: {
          type: 'string',
          description: '可选工作区短名过滤（例如 project-alpha）。',
        },
        conversationId: {
          type: 'string',
          description: '可选历史会话 ID（支持前缀），用于读取对应 transcript.jsonl 原话摘要。',
        },
        includeSessions: {
          type: 'boolean',
          description: '是否同时检索会话索引，默认为 true。',
        },
        includeForgotten: {
          type: 'boolean',
          description: '是否包含已标记遗忘的条目，默认为 false。',
        },
        limit: {
          type: 'integer',
          description: '每类最多返回条数，默认 10，最大 30。',
        },
      },
    },
  },
  {
    name: 'memory_forget',
    description:
      '将某条记忆标为「别再提」（默认软隐藏，保留历史可撤回）或恢复遗忘。仅传 query 时若命中多条会列出候选防误伤。',
    inputSchema: {
      type: 'object',
      properties: {
        id: {
          type: 'string',
          description: '要处理的记忆 ID（支持唯一前缀，如 mem-20261127-a1b2c3）。',
        },
        query: {
          type: 'string',
          description: '当不知道 ID 时按关键词匹配；仅唯一命中时直接执行，多条命中返回候选列表。',
        },
        reason: {
          type: 'string',
          description: '可选遗忘原因说明。',
        },
        undo: {
          type: 'boolean',
          description: '设为 true 可恢复此前已遗忘的条目。',
        },
      },
    },
  },
  {
    name: 'memory_audit',
    description:
      '对跨工作区记忆账本执行零 LLM 确定性体检（严格只读）：检查账本总量与坏行、开场注入预算与截断风险、长期未更新的项目地图、高相似重复记忆候选，以及超长或异常的 supersedes 链，生成「清醒梦」整理建议清单。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: {
          type: 'string',
          description: '可选工作区短名过滤（省略则体检全工作区账本）。',
        },
        staleDays: {
          type: 'integer',
          description: '项目地图超期未更新的天数阈值，默认 30。',
        },
        maxChainLength: {
          type: 'integer',
          description: 'supersedes 更正链深度告警阈值，默认 3。',
        },
      },
    },
  },
];

/**
 * 向 stdout 写出一行合法 JSON-RPC 2.0 消息（绝不混入调试文本）。
 * @param {object} msg
 */
function writeRpc(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function sendResult(id, result) {
  writeRpc({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message) {
  writeRpc({ jsonrpc: '2.0', id, error: { code, message } });
}

function textResult(text, isError = false) {
  const out = { content: [{ type: 'text', text: String(text) }] };
  if (isError) out.isError = true;
  return out;
}

/**
 * 分发处理具体 MCP 工具调用。
 * @param {string} name
 * @param {object} args
 */
function handleToolCall(name, args = {}) {
  const dataDir = getDataDir();
  ensureStore(dataDir);

  if (name === 'memory_remember') {
    const kind = args.kind || 'memory';
    const ws = detectWorkspace({
      workspace: args.workspace,
      workspacePaths: args.workspacePath ? [args.workspacePath] : [],
      cwd: args.workspacePath || '',
    });

    if (kind === 'preference') {
      const res = upsertPreference(dataDir, {
        summary: args.summary,
        detail: args.detail,
        tags: args.tags,
      });
      return textResult(
        `已${res.action === 'updated' ? '更新' : '记入'}长期偏好：${res.line}`
      );
    }

    if (kind === 'project') {
      const res = upsertProject(dataDir, {
        workspace: ws.name,
        workspacePath: ws.path,
        summary: args.summary,
        detail: args.detail,
      });
      return textResult(
        `已${res.action === 'updated' ? '原地更新' : '新增'}项目地图 [${res.workspace}]：${args.summary}`
      );
    }

    if (kind === 'memory') {
      const res = addMemory(dataDir, {
        workspace: ws.name,
        workspacePath: ws.path,
        category: args.category || 'lesson',
        summary: args.summary,
        detail: args.detail,
        tags: args.tags,
        supersedes: args.supersedes,
      });
      const supText = res.record.supersedes ? `（已替代旧条目 ${res.record.supersedes}）` : '';
      return textResult(
        `已记入跨工作区记忆 ${res.record.id} [${res.record.workspace}][${res.record.category}]：${res.record.summary}${supText}`
      );
    }

    return textResult(`不支持的 kind：${kind}`, true);
  }

  if (name === 'memory_recall') {
    const output = recallMemories(dataDir, {
      query: args.query,
      workspace: args.workspace,
      conversationId: args.conversationId,
      includeSessions: args.includeSessions,
      includeForgotten: args.includeForgotten,
      limit: args.limit,
    });
    return textResult(output);
  }

  if (name === 'memory_forget') {
    const res = forgetMemory(dataDir, {
      id: args.id,
      query: args.query,
      reason: args.reason,
      undo: args.undo,
    });
    if (res.notFound) {
      return textResult('未找到匹配的记忆条目，未做任何修改。');
    }
    if (res.ambiguous) {
      const list = res.candidates
        .map((c) => `- ${c.id} [${c.workspace}] ${c.summary}`)
        .join('\n');
      return textResult(
        `关键词命中多条记录，为防止误删已取消执行；请指定具体 id 后重试：\n${list}`
      );
    }
    if (res.undo) {
      return textResult(`已恢复记忆 ${res.record.id} [${res.record.workspace}]：${res.record.summary}`);
    }
    return textResult(`已将记忆标为「别再提」(${res.record.id})：${res.record.summary}`);
  }

  if (name === 'memory_audit') {
    const report = auditMemories(dataDir, {
      workspace: args.workspace,
      staleDays: args.staleDays,
      maxChainLength: args.maxChainLength,
    });
    return textResult(report.markdown);
  }

  return textResult(`未知工具：${name}`, true);
}

/**
 * 处理单条 JSON-RPC 请求或通知。
 * @param {object} msg
 */
function handleMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;

  // 没有 id 的属于 JSON-RPC notification，无需响应
  if (id === undefined || id === null) {
    return;
  }

  try {
    if (method === 'initialize') {
      return sendResult(id, {
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') {
      return sendResult(id, {});
    }

    if (method === 'tools/list') {
      return sendResult(id, { tools: TOOLS });
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      const result = handleToolCall(toolName, toolArgs);
      return sendResult(id, result);
    }

    return sendError(id, -32601, `Method not found: ${method}`);
  } catch (err) {
    if (method === 'tools/call') {
      return sendResult(id, textResult(`执行失败：${err?.message || err}`, true));
    }
    return sendError(id, -32603, err?.message || String(err));
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  try {
    const parsed = JSON.parse(trimmed);
    handleMessage(parsed);
  } catch (err) {
    process.stderr.write(`[agy-memory:mcp] JSON 解析失败: ${err?.message || err}\n`);
  }
});
