#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { checkedPath } from '../lib/fs-safe.mjs';
import { getL3ArchiveStats, queryL3Entries, resolveL3Root } from '../lib/l3.mjs';
import { redactFields, redactText } from '../lib/redact.mjs';
import { fileURLToPath } from 'node:url';
import {
  addMemory,
  ensureStore,
  forgetMemory,
  getDataDir,
  markAuditCompleted,
  upsertPreference,
  upsertProject,
} from '../lib/store.mjs';
import { recallMemories } from '../lib/recall.mjs';
import { auditMemories } from '../lib/audit.mjs';
import {
  applyDreamProposals,
  formatDreamStatusMarkdown,
  getDreamStatus,
  proposeDreamActions,
  rejectDreamProposals,
  rollbackDreamSnapshot,
} from '../lib/dream.mjs';
import {
  inspectMaintenance,
  runMaintenance,
  setDreamQueueItemDismissed,
  syncDreamQueueFromAudit,
} from '../lib/maintain.mjs';
import { buildDashboardSnapshot } from '../lib/dashboard.mjs';
import { commitImportData, parseImportMarkdown } from '../lib/import.mjs';
import { clipSafe } from '../lib/text.mjs';
import { isConversationId } from '../lib/transcript.mjs';
import {
  clearSessionPrivacy,
  getSessionPrivacy,
  isEnvIncognito,
  listSessionPrivacy,
  setSessionPrivacy,
} from '../lib/session-privacy.mjs';
import { listTopics, readTopic, writeTopic } from '../lib/topics.mjs';
import { detectWorkspace } from '../lib/workspace.mjs';

const DASHBOARD_URI = 'ui://agy-memory/dashboard.html';
const DASHBOARD_MIME = 'text/html;profile=mcp-app';
const DEFAULT_DASHBOARD_HTML_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../ui/dashboard.html'
);

const PKG_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    return pkg.version || '0.10.3';
  } catch {
    return '0.10.3';
  }
})();

/**
 * 读取单文件自包含可视化面板 HTML（优先读取环境变量 AGY_MEMORY_APP_HTML 方便热调试）。
 * @returns {string}
 */
function readDashboardHtml() {
  const overridePath = process.env.AGY_MEMORY_APP_HTML?.trim();
  const targetPath = overridePath ? path.resolve(overridePath) : DEFAULT_DASHBOARD_HTML_PATH;
  if (!fs.existsSync(targetPath)) {
    throw new Error(`未找到可视化面板 HTML 文件：${targetPath}（请先运行 npm run build:ui）`);
  }
  return fs.readFileSync(targetPath, 'utf8');
}

const SERVER_INFO = {
  name: 'agy-memory',
  version: PKG_VERSION,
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
        sourceConversationId: {
          type: 'string',
          description:
            '可选来源会话 ID（有效会话标识/UUID），用于将该记忆 1:1 锚跳到 L3 原话双册（journal/ 与 works/）；必须由调用方按当前会话显式传入。',
        },
      },
      required: ['summary'],
    },
  },
  {
    name: 'memory_recall',
    description:
      '按关键词、工作区或 conversationId 检索跨工作区长期记忆、跨区主题页（含 1 跳 [[双链]] 自动展开）、项目地图、偏好与会话索引；传 conversationId 可抽取历史会话原话证据（本地缺失时自动回退 L3 档案）；显式传 books 可流式检索 L3 原话双册。',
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
          description: '可选历史会话 ID（支持前缀），用于读取对应 transcript.jsonl 或 L3 原话摘要。',
        },
        books: {
          type: 'string',
          enum: ['journal', 'works', 'both'],
          description: '可选 L3 原话级归档检索：省略则不触碰 L3；传 journal 翻纯对话原话，传 works 翻工具执行过程，传 both 同查双册。',
        },
        dateFrom: {
          type: 'string',
          description: '可选 L3 起始日期过滤（YYYY-MM-DD，仅传 books 时生效）。',
        },
        dateTo: {
          type: 'string',
          description: '可选 L3 结束日期过滤（YYYY-MM-DD，仅传 books 时生效）。',
        },
        deviceId: {
          type: 'string',
          description: '可选 L3 设备 ID 过滤（仅传 books 时生效）。',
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
        cascadeSuperseded: {
          type: 'boolean',
          description:
            '仅 undo=false 时有效：设为 true 可连带软隐藏其更正链上失去保护的旧替代记录（防“剥洋葱”式旧记录重浮）；分叉仍被其他活跃条目保护的旧记录绝不误伤。',
        },
        excludeIds: {
          type: 'array',
          items: { type: 'string' },
          description:
            '仅 cascadeSuperseded=true 时有效：手动保底不连带隐藏的旧记录 ID 数组（支持唯一前缀）；保底记录重浮后将继续遮盖其更旧前驱。',
        },
      },
    },
  },
  {
    name: 'memory_audit',
    description:
      '对跨工作区记忆账本执行零 LLM 确定性体检（默认严格只读，不改写 state.json 与 dream-queue.json；显式传 recordAudit=true 时同步记录体检时间并刷新待办队列）：检查账本总量与坏行、开场注入预算与截断风险、长期未更新的项目地图、高相似重复记忆候选、标签大小写分裂，以及超长或异常的 supersedes 链。',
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
          description: 'supersedes 更正链深度告警阈值，默认 5。',
        },
        recordAudit: {
          type: 'boolean',
          description: '默认 false（真只读零写盘）；设为 true 时同步更新 state.json.lastAuditAt 与 dream-queue.json。',
        },
      },
    },
  },
  {
    name: 'memory_dream',
    description:
      '哈基秘书「清醒梦」定期优化与双层清理引擎：支持 status（查机械保洁状态、待办队列与待审提案）、maintain（执行或预演零 LLM 机械保洁）、propose（起草语义级整理提案，仅落草稿不改正式账本）、apply（经用户明确确认后强制先建回滚快照再原子落盘）、reject（驳回提案）与 rollback（按快照一键回滚）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'maintain', 'propose', 'apply', 'reject', 'rollback'],
          description: '操作类型：status / maintain / propose / apply / reject / rollback。',
        },
        dryRun: {
          type: 'boolean',
          description: '仅 action=maintain 时有效：设为 true 只读预演可清理项，不修改任何文件。',
        },
        proposals: {
          type: 'array',
          items: { type: 'object' },
          description:
            '仅 action=propose 时有效：结构化提案数组，每项含 kind（sink_project_detail | merge_memory | trim_summary | forget_memory | update_project | fix_topic）、reason、queueItemId（可选）与 payload（forget_memory 可选附带 cascadeSuperseded 与 excludeIds）。',
        },
        proposalIds: {
          type: 'array',
          items: { type: 'string' },
          description: '仅 action=apply / reject 时有效：要批准或驳回的提案 ID 数组。',
        },
        applyAll: {
          type: 'boolean',
          description: '仅 action=apply 时有效：设为 true 批准全部待审提案（须经用户确认）。',
        },
        reason: {
          type: 'string',
          description: '仅 action=reject 时有效：可选驳回原因。',
        },
        snapshotId: {
          type: 'string',
          description: '仅 action=rollback 时有效：要回滚的快照 ID（省略则回滚最近一次未回滚快照）。',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'memory_topic',
    description:
      '管理跨工作区常青主题页（~/.agy-memory/topics/*.md），支持 [[双链]] 互连：read（读取主题与关联记忆/双链）、write（新建或原地更新/追加，replace 前自动留 .bak）、list（列出全部主题路标）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'write', 'list'],
          description: '操作类型：read / write / list。',
        },
        name: {
          type: 'string',
          description: '主题名称或别名（read / write 时必填）。',
        },
        content: {
          type: 'string',
          description:
            '主题正文 Markdown（write 时必填；建议要点附来源标注如「（来源:[工作区]）」、关键拍板/踩坑可保留原话摘录与出处 id，推翻旧假设时记录「旧认知 → 实测证伪 → 现行结论」演变史，并用 [[主题名]] 互连）。',
        },
        mode: {
          type: 'string',
          enum: ['replace', 'append'],
          description: '仅 write 时使用：replace（默认，覆盖前自动留 .bak）或 append（追加段落）。',
        },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: '可选主题别名数组。',
        },
        workspaces: {
          type: 'array',
          items: { type: 'string' },
          description: '可选关联工作区短名数组。',
        },
        pin: {
          type: 'boolean',
          description: '是否置顶到开场主题路标。',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'memory_privacy',
    description:
      '管理单会话级无痕/隐私开关（本机 session-privacy.json，30 天自动过期，绝不跨机同步）：支持 status（查看指定会话开关状态）、set（设置 incognito/skipInject/skipArchive 与备注）、clear（解除单会话无痕）与 list（列出全部活跃无痕会话）。status/set/clear 必须显式传入 conversationId。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'set', 'clear', 'list'],
          description: '操作类型：status / set / clear / list。',
        },
        conversationId: {
          type: 'string',
          description: '目标会话 ID（status / set / clear 必填，须显式传入，不隐式推断）。',
        },
        incognito: {
          type: 'boolean',
          description: '仅 set 可选：设为 true 同时开启 skipInject 与 skipArchive；设为 false 同时关闭（显式 skipInject/skipArchive 优先级更高）。',
        },
        skipInject: {
          type: 'boolean',
          description: '仅 set 可选：是否在 SessionStart / PreInvocation 跳过记忆注入。',
        },
        skipArchive: {
          type: 'boolean',
          description: '仅 set 可选：是否在 Stop Hook 跳过会话索引与 L3 原话归档。',
        },
        note: {
          type: 'string',
          description: '仅 set 可选：本机隐私备注（会执行凭据拦截，绝不写入敏感密钥）。',
        },
      },
      required: ['action'],
    },
  },
  {
    name: 'memory_dashboard',
    title: '哈基秘书 · 记忆面板',
    description:
      '打开哈基秘书可视化记忆管理面板（支持浏览/搜索跨工作区记忆流、项目地图、跨区主题双链、长期偏好、会话索引，并一键遗忘/恢复或运行清醒梦体检）。所有参数均可选。',
    inputSchema: {
      type: 'object',
      properties: {
        tab: {
          type: 'string',
          enum: ['memories', 'projects', 'topics', 'sessions', 'archive', 'audit'],
          description: '可选初始标签页：memories / projects / topics / sessions / archive / audit。',
        },
        workspace: {
          type: 'string',
          description: '可选初始过滤的工作区短名。',
        },
        query: {
          type: 'string',
          description: '可选初始搜索关键词。',
        },
      },
    },
    _meta: {
      ui: {
        resourceUri: DASHBOARD_URI,
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: '哈基秘书 · 记忆面板' },
          { type: 'global', title: '哈基秘书' },
        ],
      },
    },
  },
  {
    name: 'memory_ui_snapshot',
    description: '（仅面板调用）获取哈基秘书可视化面板完整过滤快照。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        query: { type: 'string' },
        category: { type: 'string' },
        includeForgotten: { type: 'boolean' },
        includeSuperseded: { type: 'boolean' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_forget',
    description: '（仅面板调用）按 ID 将记忆标为别再提或恢复遗忘。',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        reason: { type: 'string' },
        undo: { type: 'boolean' },
        cascadeSuperseded: { type: 'boolean' },
        excludeIds: {
          type: 'array',
          items: { type: 'string' },
        },
      },
      required: ['id'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_audit',
    description: '（仅面板调用）运行零 LLM 清醒梦体检并返回结构化报告。',
    inputSchema: {
      type: 'object',
      properties: {
        workspace: { type: 'string' },
        staleDays: { type: 'integer' },
        maxChainLength: { type: 'integer' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_topic_detail',
    description: '（仅面板调用）读取指定跨区主题页结构化详情、正反向双链与关联记忆。',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
      },
      required: ['name'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_import_preview',
    description: '（仅面板调用）解析并预览待导入的 Markdown 文本（主题页或批量记忆条目），附脱敏与凭据拦截告警。',
    inputSchema: {
      type: 'object',
      properties: {
        markdown: { type: 'string' },
        mode: { type: 'string', enum: ['auto', 'topic', 'memories'] },
        defaultWorkspace: { type: 'string' },
        defaultCategory: {
          type: 'string',
          enum: ['decision', 'lesson', 'architecture', 'workflow', 'note'],
        },
      },
      required: ['markdown'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_import_commit',
    description: '（仅面板调用）将用户确认的 Markdown 导入预览结果正式落盘为主题页或跨工作区记忆条目。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['topic', 'memories'] },
        topic: { type: 'object' },
        items: {
          type: 'array',
          items: { type: 'object' },
        },
      },
      required: ['mode'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_l3_query',
    description: '（仅面板调用）按需流式分页检索 L3 原话双册归档并可选附带统计元信息。',
    inputSchema: {
      type: 'object',
      properties: {
        book: { type: 'string', enum: ['journal', 'works'] },
        query: { type: 'string' },
        workspace: { type: 'string' },
        conversationId: { type: 'string' },
        deviceId: { type: 'string' },
        dateFrom: { type: 'string' },
        dateTo: { type: 'string' },
        page: { type: 'integer' },
        pageSize: { type: 'integer' },
        includeStats: { type: 'boolean' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_l3_open_dir',
    description: '（仅面板调用）安全打开后端配置的 L3 归档目录（仅支持固定枚举白名单）。',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', enum: ['primary', 'journal', 'works'] },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_dream_status',
    description: '（仅面板调用）拉取清醒梦机械保洁状态、语义待办清单、待审提案与可回滚快照列表。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_maintain',
    description: '（仅面板调用）在侧边栏预演或执行一次零 LLM 确定性机械保洁。',
    inputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean' },
      },
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_dream_action',
    description: '（仅面板调用）在侧边栏批准/驳回清醒梦提案、忽略/恢复待办项或回滚上次快照。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['apply', 'reject', 'rollback', 'dismiss_queue', 'restore_queue'],
        },
        proposalIds: {
          type: 'array',
          items: { type: 'string' },
        },
        applyAll: { type: 'boolean' },
        reason: { type: 'string' },
        snapshotId: { type: 'string' },
        queueItemId: { type: 'string' },
      },
      required: ['action'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
  },
  {
    name: 'memory_ui_privacy_clear',
    description: '（仅面板调用）一键解除指定会话的无痕/隐私开关并返回最新列表。',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: { type: 'string' },
      },
      required: ['conversationId'],
    },
    _meta: {
      ui: {
        visibility: ['app'],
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
  const out = { content: [{ type: 'text', text: redactText(text) }] };
  if (isError) out.isError = true;
  return out;
}

function appResult(text, structuredContent, isError = false) {
  const safe = redactFields(structuredContent);
  const out = {
    content: [{ type: 'text', text: text === JSON.stringify(structuredContent) ? JSON.stringify(safe) : redactText(text) }],
    structuredContent: safe,
  };
  if (isError) out.isError = true;
  return out;
}

/**
 * 分发处理具体 MCP 工具调用。
 * @param {string} name
 * @param {object} args
 */
function handleToolCall(name, args = {}) {
  const schema = TOOLS.find(tool => tool.name === name)?.inputSchema;
  if (!schema) return textResult('未知工具', true);
  if (!args || typeof args !== 'object' || Array.isArray(args)) {
    return textResult('工具参数必须是对象', true);
  }
  for (const [key, rule] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(args, key)) {
      if (schema.required?.includes(key)) return textResult(`缺少参数 ${key}`, true);
      continue;
    }
    const value = args[key];
    let valid = false;
    if (rule.type === 'array') {
      const itemType = rule.items?.type || 'string';
      valid =
        Array.isArray(value) &&
        value.every((v) =>
          itemType === 'object' ? Boolean(v) && typeof v === 'object' && !Array.isArray(v) : typeof v === itemType
        );
    } else if (rule.type === 'object') {
      valid = Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    } else if (rule.type === 'integer') {
      valid = Number.isSafeInteger(value);
    } else {
      valid = typeof value === rule.type;
    }
    if (!valid || (rule.enum && !rule.enum.includes(value))) return textResult(`参数无效 ${key}`, true);
  }
  if (name === 'memory_remember' || (name === 'memory_topic' && args.action === 'write')) {
    if (Object.values(args).flat().some(v => typeof v === 'string' && v !== redactText(v))) {
      return textResult('写入内容含可识别的凭据，请移除后重试', true);
    }
  } else if ((name === 'memory_forget' || name === 'memory_ui_forget') &&
      typeof args.reason === 'string' && args.reason !== redactText(args.reason)) {
    return textResult('写入内容含可识别的凭据，请移除后重试', true);
  } else if (name === 'memory_privacy' &&
      ((typeof args.note === 'string' && args.note !== redactText(args.note)) ||
        (typeof args.conversationId === 'string' && args.conversationId !== redactText(args.conversationId)))) {
    return textResult('写入内容含可识别的凭据，请移除后重试', true);
  }
  const dataDir = getDataDir();
  const isRollback = (name === 'memory_dream' || name === 'memory_ui_dream_action') && args.action === 'rollback';
  if (!isRollback) ensureStore(dataDir);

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
      if (!res.ok) return textResult(res.warning, true);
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
        sourceConversationId: args.sourceConversationId,
      });
      const supText = res.record.supersedes ? `（已替代旧条目 ${res.record.supersedes}）` : '';
      const srcText = res.record.sourceConversationId ? `（已关联来源会话：${res.record.sourceConversationId}）` : '';
      return textResult(
        `已记入跨工作区记忆 ${res.record.id} [${res.record.workspace}][${res.record.category}]：${res.record.summary}${supText}${srcText}`
      );
    }

    return textResult(`不支持的 kind：${kind}`, true);
  }

  if (name === 'memory_recall') {
    for (const [k, label] of [['dateFrom', '起始日期 dateFrom'], ['dateTo', '结束日期 dateTo']]) {
      if (typeof args[k] === 'string' && args[k].trim() && !/^\d{4}-\d{2}-\d{2}$/.test(args[k].trim())) {
        return textResult(`${label} 必须为 YYYY-MM-DD 格式`, true);
      }
    }
    const output = recallMemories(dataDir, {
      query: args.query,
      workspace: args.workspace,
      conversationId: args.conversationId,
      books: args.books,
      dateFrom: typeof args.dateFrom === 'string' ? args.dateFrom.trim() : undefined,
      dateTo: typeof args.dateTo === 'string' ? args.dateTo.trim() : undefined,
      deviceId: typeof args.deviceId === 'string' ? args.deviceId.trim() : undefined,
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
      cascadeSuperseded: args.cascadeSuperseded,
      excludeIds: args.excludeIds,
    });
    if (res.notFound) {
      return textResult('未找到匹配的记忆条目，未做任何修改。');
    }
    if (res.ambiguous) {
      const list = res.candidates
        .map((c) => `- ${c.id} [${c.workspace}] ${c.summary}`)
        .join('\n');
      const prompt = new Set(res.candidates.map(c => c.id)).size === 1
        ? '不同历史记忆共用同一完整 ID，请核对原始分片。'
        : '命中多条记录，请指定具体 id 后重试。';
      return textResult(`为防止误删已取消执行。${prompt}\n${list}`);
    }
    if (res.undo) {
      return textResult(`已恢复记忆 ${res.record.id} [${res.record.workspace}]：${res.record.summary}`);
    }
    const parts = [`已将记忆标为「别再提」(${res.record.id})：${res.record.summary}`];
    if (Array.isArray(res.cascadedIds) && res.cascadedIds.length > 0) {
      parts.push(`（已连带隐藏整条更正链旧版本 ${res.cascadedIds.length} 条：${res.cascadedIds.join(', ')}）`);
    }
    if (Array.isArray(res.skippedExcludedIds) && res.skippedExcludedIds.length > 0) {
      parts.push(`（已按 excludeIds 保底保留 ${res.skippedExcludedIds.length} 条：${res.skippedExcludedIds.join(', ')}）`);
    }
    if (Array.isArray(res.resurfacedSuperseded) && res.resurfacedSuperseded.length > 0) {
      const preview = res.resurfacedSuperseded
        .slice(0, 5)
        .map((item) => `- ${item.id} [${item.workspace || 'global'}] ${clipSafe(item.summary || '', 60)}`)
        .join('\n');
      const more =
        res.resurfacedSuperseded.length > 5
          ? `\n（其余 ${res.resurfacedSuperseded.length - 5} 条省略）`
          : '';
      parts.push(
        `⚠️ 隐藏本条后将有 ${res.resurfacedSuperseded.length} 条旧替代记录重新浮回活跃列表：\n` +
          `${preview}${more}\n` +
          '提示：如需一并隐藏整条更正链旧版本，可传 cascadeSuperseded: true（或用 excludeIds 保底某条）。'
      );
    }
    return textResult(parts.join('\n'));
  }

  if (name === 'memory_audit') {
    const report = auditMemories(dataDir, {
      workspace: args.workspace,
      staleDays: args.staleDays,
      maxChainLength: args.maxChainLength,
    });
    if (args.recordAudit === true) {
      try {
        markAuditCompleted(dataDir);
        syncDreamQueueFromAudit(dataDir, report);
      } catch {
        // 记录体检时间或待办队列失败不影响返回体检报告
      }
    }
    return textResult(report.markdown);
  }

  if (name === 'memory_dream') {
    const action = String(args.action || '').trim();
    if (action === 'status') {
      const status = getDreamStatus(dataDir);
      return textResult(formatDreamStatusMarkdown(status));
    }
    if (action === 'maintain') {
      const res = args.dryRun
        ? inspectMaintenance(dataDir)
        : runMaintenance(dataDir, { trigger: 'manual' });
      const s = res.summary;
      const modeLabel = s.dryRun ? '只读预演' : '执行完成';
      const lines = [
        `### 清醒梦零 LLM 机械保洁（${modeLabel}）`,
        `- 超期备份 (.bak)：${s.removedBakCount} 个｜残留临时 (.tmp)：${s.removedTmpCount} 个｜L3 works 压缩：${s.compressedWorksCount || 0} 片`,
        `- 日志轮转：${s.rotatedLogCount} 个｜隔离坏会话行：${s.quarantinedSessionBadLines} 条｜修剪过期会话守卫：${s.prunedConvGuards} 条`,
        `- 预计/已释放空间：${s.reclaimedBytes} 字节｜体检总评：${s.overallHealth}｜语义待办：${s.dreamQueueActive}/${s.dreamQueueTotal} 项`,
      ];
      if (res.warnings.length > 0) {
        lines.push(`- 警告：${res.warnings.join('；')}`);
      }
      return textResult(lines.join('\n'));
    }
    if (action === 'propose') {
      try {
        const res = proposeDreamActions(dataDir, args.proposals);
        const lines = [
          `已生成 **${res.created.length}** 条清醒梦待审提案（仅落草稿，尚未改动正式账本；当前待审总计 ${res.pendingCount} 条）：`,
          ...res.created.map((p) => `- \`${p.id}\` [${p.kind}] ${p.title}`),
          '',
          '请由用户在对话或侧边栏「清醒梦体检」面板确认后，再调用 `memory_dream(action="apply", proposalIds=[...])` 落盘。',
        ];
        return textResult(lines.join('\n'));
      } catch (err) {
        return textResult(err?.message || '起草清醒梦提案失败', true);
      }
    }
    if (action === 'apply') {
      try {
        const res = applyDreamProposals(dataDir, {
          proposalIds: args.proposalIds,
          applyAll: Boolean(args.applyAll),
        });
        if (!res.ok && res.applied.length === 0) {
          return textResult(res.error || '未能落盘任何提案', true);
        }
        const lines = [
          `清醒梦提案落盘完成（回滚快照：\`${res.snapshotId}\`）：成功 **${res.applied.length}** 条，失败 **${res.failed.length}** 条。`,
          ...res.applied.map((a) => {
            const extra =
              a.kind === 'forget_memory' && Number(a.result?.cascadedCount) > 0
                ? `（实际连带隐藏 ${a.result.cascadedCount} 条旧版本）`
                : '';
            return `- ✅ \`${a.id}\` ${a.title}${extra}`;
          }),
          ...res.failed.map((f) => `- ⚠️ \`${f.id}\` ${f.error}`),
          '',
          `快照保留且文件未再改动时，可调用 \`memory_dream(action="rollback", snapshotId="${res.snapshotId}")\` 恢复。`,
        ];
        return textResult(lines.join('\n'), res.failed.length > 0 && res.applied.length === 0);
      } catch (err) {
        return textResult(err?.message || '落盘清醒梦提案失败', true);
      }
    }
    if (action === 'reject') {
      try {
        const res = rejectDreamProposals(dataDir, args.proposalIds, { reason: args.reason });
        return textResult(`已驳回 ${res.rejectedIds.length} 条提案（当前剩余待审 ${res.pendingCount} 条）。`);
      } catch (err) {
        return textResult(err?.message || '驳回提案失败', true);
      }
    }
    if (action === 'rollback') {
      try {
        const res = rollbackDreamSnapshot(dataDir, { snapshotId: args.snapshotId });
        return textResult(
          `已按快照 \`${res.snapshotId}\` 完成一键回滚：恢复 ${res.restoredFiles.length} 个账本文件` +
            `${res.removedCreatedFiles.length > 0 ? `，清理新建文件 ${res.removedCreatedFiles.length} 个` : ''}，关联提案已标记为 rolled_back。`
        );
      } catch (err) {
        return textResult(err?.message || '回滚清醒梦快照失败', true);
      }
    }
    return textResult(`不支持的 action：${action}`, true);
  }

  if (name === 'memory_topic') {
    const action = args.action;
    if (action === 'list') {
      const { topics } = listTopics(dataDir);
      if (topics.length === 0) {
        return textResult('当前暂无跨区主题页，可通过 action="write" 新建。');
      }
      const lines = topics.map((t) => {
        const aliasStr = t.aliases.length > 0 ? ` [别名:${t.aliases.join('/')}]` : '';
        const wsStr = t.workspaces.length > 0 ? ` [来源:${t.workspaces.join(',')}]` : '';
        const pinMark = t.pin ? '📌' : '';
        return `- ${pinMark}[[${t.title}]]${aliasStr}${wsStr}（更新:${t.updated || '未知'}｜入链:${t.inLinks.length}｜出链:${t.outLinks.length}）`;
      });
      return textResult(`### 跨区主题路标 (${topics.length})\n${lines.join('\n')}`);
    }

    if (action === 'read') {
      const res = readTopic(dataDir, args.name);
      if (!res.found) {
        return textResult(`未找到主题页：${args.name || ''}`);
      }
      const t = res.topic;
      const metaParts = [];
      if (t.aliases.length > 0) metaParts.push(`别名:${t.aliases.join('/')}`);
      if (t.workspaces.length > 0) metaParts.push(`来源:${t.workspaces.join(',')}`);
      if (t.updated) metaParts.push(`更新:${t.updated}`);
      const parts = [
        `### [[${t.title}]]${metaParts.length ? `（${metaParts.join('｜')}）` : ''}`,
        t.body || '（暂无正文）',
      ];
      if (res.resolvedOutLinks.length > 0) {
        parts.push(
          '#### 出链\n' +
            res.resolvedOutLinks
              .map((l) => `- [[${l.title}]]${l.exists ? '' : '（⚠️ 断链/尚未建页）'}`)
              .join('\n')
        );
      }
      if (res.inLinks.length > 0) {
        parts.push('#### 入链\n' + res.inLinks.map((l) => `- [[${l.title}]]`).join('\n'));
      }
      if (res.relatedMemories.length > 0) {
        parts.push(
          '#### 标签关联记忆\n' +
            res.relatedMemories
              .map((m) => `- [${m.workspace}][${m.category}] ${m.summary} (id:${m.id})`)
              .join('\n')
        );
      }
      return textResult(parts.join('\n\n'));
    }

    if (action === 'write') {
      const res = writeTopic(dataDir, {
        name: args.name,
        content: args.content,
        mode: args.mode,
        aliases: args.aliases,
        workspaces: args.workspaces,
        pin: args.pin,
      });
      const outText =
        res.outLinks.length > 0
          ? `；识别到出链：${res.outLinks.map((l) => `[[${l.raw}]]`).join(' ')}`
          : '';
      return textResult(
        `已${res.action === 'updated' ? `更新(${res.mode})` : '新建'}跨区主题页 [[${res.title}]] (slug:${res.slug})${outText}`
      );
    }

    return textResult(`不支持的 action：${action}`, true);
  }

  if (name === 'memory_privacy') {
    const action = String(args.action || '').trim();
    if (action === 'list') {
      const items = listSessionPrivacy(dataDir);
      const envOn = isEnvIncognito();
      const lines = [
        `### 单会话无痕/隐私开关（环境变量全局无痕：${envOn ? '开启 (AGY_MEMORY_INCOGNITO)' : '关闭'}）`,
      ];
      if (items.length === 0) {
        lines.push('- 当前没有活跃的单会话无痕记录。');
      } else {
        for (const it of items) {
          const modeLabel = it.incognito
            ? '完全无痕（禁注入+禁归档）'
            : it.skipInject
              ? '仅禁注入'
              : '仅禁归档';
          const notePart = it.note ? `｜备注：${it.note}` : '';
          lines.push(`- \`${it.conversationId}\`：${modeLabel}（更新：${it.updatedAt}${notePart}）`);
        }
      }
      return textResult(lines.join('\n'));
    }

    const convId = typeof args.conversationId === 'string' ? args.conversationId.trim() : '';
    if (!convId) {
      return textResult(`${action} 操作必须显式传入 conversationId`, true);
    }
    if (convId.length > 128 || !isConversationId(convId)) {
      return textResult('conversationId 格式无效，需为有效会话标识', true);
    }

    if (action === 'status') {
      const st = getSessionPrivacy(dataDir, convId);
      const srcLabel =
        st.source === 'env'
          ? '环境变量全局覆盖 (AGY_MEMORY_INCOGNITO)'
          : st.source === 'session'
            ? '单会话开关 (session-privacy.json)'
            : '默认（未开启）';
      const extra = [];
      if (st.updatedAt) extra.push(`更新：${st.updatedAt}`);
      if (st.note) extra.push(`备注：${st.note}`);
      return textResult(
        `会话 \`${convId}\` 隐私状态：incognito=${st.incognito}｜skipInject=${st.skipInject}｜skipArchive=${st.skipArchive}｜来源：${srcLabel}` +
          (extra.length ? `（${extra.join('｜')}）` : '')
      );
    }

    if (action === 'set') {
      const res = setSessionPrivacy(dataDir, {
        conversationId: convId,
        ...(typeof args.incognito === 'boolean' ? { incognito: args.incognito } : {}),
        ...(typeof args.skipInject === 'boolean' ? { skipInject: args.skipInject } : {}),
        ...(typeof args.skipArchive === 'boolean' ? { skipArchive: args.skipArchive } : {}),
        ...(Object.hasOwn(args, 'note') ? { note: args.note } : {}),
      });
      const envHint = isEnvIncognito() ? '（提示：当前进程环境变量 AGY_MEMORY_INCOGNITO 已开启，实际生效为全局无痕）' : '';
      if (res.removed) {
        return textResult(`已关闭并移除会话 \`${res.conversationId}\` 的无痕开关记录。${envHint}`);
      }
      const notePart = res.note ? `｜备注：${res.note}` : '';
      return textResult(
        `已更新会话 \`${res.conversationId}\` 隐私开关：incognito=${res.incognito}｜skipInject=${res.skipInject}｜skipArchive=${res.skipArchive}${notePart}${envHint}`
      );
    }

    if (action === 'clear') {
      const res = clearSessionPrivacy(dataDir, convId);
      return textResult(
        res.existed
          ? `已解除会话 \`${res.conversationId}\` 的无痕/隐私开关。`
          : `会话 \`${res.conversationId}\` 当前未开启无痕开关，无需清除。`
      );
    }

    return textResult(`不支持的 action：${action}`, true);
  }

  if (name === 'memory_dashboard') {
    const snap = buildDashboardSnapshot(dataDir, {
      workspace: args.workspace,
      query: args.query,
    });
    const validTabs = new Set(['memories', 'projects', 'topics', 'sessions', 'archive', 'audit']);
    const initialTab = validTabs.has(args.tab) ? args.tab : 'memories';
    const initialWorkspace = typeof args.workspace === 'string' ? args.workspace.trim() : '';
    const initialQuery = typeof args.query === 'string' ? args.query.trim() : '';
    const s = snap.stats;
    const snapBytes = Buffer.byteLength(JSON.stringify(snap), 'utf8');
    const structured = {
      initialTab,
      initialWorkspace,
      initialQuery,
      stats: s,
      ...(snapBytes <= 200 * 1024 ? { initialSnapshot: snap } : {}),
    };
    return appResult(
      `已打开哈基秘书记忆面板（项目 ${s.projectCount} 个｜有效记忆 ${s.activeMemoryCount} 条｜主题页 ${s.topicCount} 篇｜最近会话 ${s.sessionCount} 条）`,
      structured
    );
  }

  if (name === 'memory_ui_snapshot') {
    const snap = buildDashboardSnapshot(dataDir, {
      workspace: args.workspace,
      query: args.query,
      category: args.category,
      includeForgotten: Boolean(args.includeForgotten),
      includeSuperseded: Boolean(args.includeSuperseded),
    });
    return appResult(JSON.stringify(snap), snap);
  }

  if (name === 'memory_ui_forget') {
    const res = forgetMemory(dataDir, {
      id: args.id,
      reason: args.reason,
      undo: Boolean(args.undo),
      cascadeSuperseded: Boolean(args.cascadeSuperseded),
      excludeIds: args.excludeIds,
    });
    return appResult(JSON.stringify(res), res);
  }

  if (name === 'memory_ui_audit') {
    const report = auditMemories(dataDir, {
      workspace: args.workspace,
      staleDays: args.staleDays,
      maxChainLength: args.maxChainLength,
    });
    try {
      markAuditCompleted(dataDir);
      syncDreamQueueFromAudit(dataDir, report);
    } catch {
      // 记录体检时间或待办队列失败不影响返回体检报告
    }
    return appResult(JSON.stringify(report), report);
  }

  if (name === 'memory_ui_topic_detail') {
    const res = readTopic(dataDir, args.name);
    const payload = {
      found: Boolean(res.found),
      ...(res.slug ? { slug: res.slug } : {}),
      ...(res.reason ? { reason: res.reason } : {}),
      topic: res.topic
        ? {
            slug: res.topic.slug,
            title: res.topic.title,
            aliases: res.topic.aliases,
            workspaces: res.topic.workspaces,
            pin: res.topic.pin,
            updated: res.topic.updated,
            body: res.topic.body,
            parseError: res.topic.parseError,
          }
        : null,
      resolvedOutLinks: res.resolvedOutLinks || [],
      inLinks: res.inLinks || [],
      relatedMemories: res.relatedMemories || [],
    };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'memory_ui_import_preview') {
    const preview = parseImportMarkdown(args.markdown, {
      mode: args.mode,
      defaultWorkspace: args.defaultWorkspace,
      defaultCategory: args.defaultCategory,
      dataDir,
    });
    return appResult(JSON.stringify(preview), preview);
  }

  if (name === 'memory_ui_import_commit') {
    const res = commitImportData(dataDir, {
      mode: args.mode,
      topic: args.topic,
      items: args.items,
    });
    return appResult(JSON.stringify(res), res);
  }

  if (name === 'memory_ui_l3_query') {
    for (const [k, label] of [['dateFrom', '起始日期 dateFrom'], ['dateTo', '结束日期 dateTo']]) {
      if (typeof args[k] === 'string' && args[k].trim() && !/^\d{4}-\d{2}-\d{2}$/.test(args[k].trim())) {
        return textResult(`${label} 必须为 YYYY-MM-DD 格式`, true);
      }
    }
    const result = queryL3Entries(dataDir, {
      book: args.book === 'works' ? 'works' : 'journal',
      query: args.query,
      workspace: args.workspace,
      conversationId: args.conversationId,
      deviceId: typeof args.deviceId === 'string' ? args.deviceId.trim() : undefined,
      dateFrom: typeof args.dateFrom === 'string' ? args.dateFrom.trim() : undefined,
      dateTo: typeof args.dateTo === 'string' ? args.dateTo.trim() : undefined,
      page: args.page,
      pageSize: args.pageSize,
    });
    const payload = {
      ...(args.includeStats !== false ? { stats: getL3ArchiveStats(dataDir) } : {}),
      result,
    };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'memory_ui_l3_open_dir') {
    const target = args.target === 'journal' || args.target === 'works' ? args.target : 'primary';
    const primaryRoot = resolveL3Root(dataDir);
    let openDir = primaryRoot;
    if (target !== 'primary') {
      const candidate = checkedPath(primaryRoot, target);
      const subStat = fs.lstatSync(candidate, { throwIfNoEntry: false });
      if (subStat && subStat.isDirectory() && !subStat.isSymbolicLink()) {
        openDir = candidate;
      }
    }
    const st = openDir === primaryRoot
      ? fs.statSync(openDir, { throwIfNoEntry: false })
      : fs.lstatSync(openDir, { throwIfNoEntry: false });
    if (!st || !st.isDirectory() || (openDir !== primaryRoot && st.isSymbolicLink())) {
      return textResult('L3 归档目录尚未生成或不是普通目录', true);
    }
    if (process.env.AGY_MEMORY_NO_OPEN === '1') {
      const payload = { opened: true, simulated: true, target, path: openDir };
      return appResult(JSON.stringify(payload), payload);
    }
    const cmd = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
    const child = spawn(cmd, [openDir], {
      shell: false,
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => {});
    child.unref();
    const payload = { opened: true, target, path: openDir };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'memory_ui_dream_status') {
    const status = getDreamStatus(dataDir);
    return appResult(JSON.stringify(status), status);
  }

  if (name === 'memory_ui_maintain') {
    const res = args.dryRun
      ? inspectMaintenance(dataDir)
      : runMaintenance(dataDir, { trigger: 'ui' });
    const status = getDreamStatus(dataDir);
    const payload = { result: res, status };
    return appResult(JSON.stringify(payload), payload);
  }

  if (name === 'memory_ui_dream_action') {
    const action = String(args.action || '').trim();
    try {
      let actionResult = null;
      if (action === 'apply') {
        actionResult = applyDreamProposals(dataDir, {
          proposalIds: args.proposalIds,
          applyAll: Boolean(args.applyAll),
        });
      } else if (action === 'reject') {
        actionResult = rejectDreamProposals(dataDir, args.proposalIds, { reason: args.reason });
      } else if (action === 'rollback') {
        actionResult = rollbackDreamSnapshot(dataDir, { snapshotId: args.snapshotId });
      } else if (action === 'dismiss_queue' || action === 'restore_queue') {
        actionResult = setDreamQueueItemDismissed(dataDir, args.queueItemId, action === 'dismiss_queue');
      } else {
        return textResult(`不支持的清醒梦操作：${action}`, true);
      }
      const status = getDreamStatus(dataDir);
      const payload = { ok: Boolean(actionResult?.ok !== false), action, result: actionResult, status };
      return appResult(JSON.stringify(payload), payload, payload.ok === false);
    } catch (err) {
      return textResult(err?.message || '执行清醒梦操作失败', true);
    }
  }

  if (name === 'memory_ui_privacy_clear') {
    const res = clearSessionPrivacy(dataDir, args.conversationId);
    const payload = {
      ...res,
      privacySessions: listSessionPrivacy(dataDir),
      envIncognito: isEnvIncognito(),
    };
    return appResult(JSON.stringify(payload), payload);
  }

  return textResult(`未知工具：${name}`, true);
}

// Only a fixed, reviewed message may cross the RPC boundary.
const PUBLIC_TOOL_ERRORS = new Set([
  '归档游标读取失败，已保留无痕开关',
  '无法保存当前归档游标，已保留无痕开关',
  '未找到要替代的旧记忆 ID',
  '前缀命中多条旧记忆，请提供完整 ID',
  'excludeIds 前缀命中多条记忆，请提供完整 ID',
  'sourceConversationId 格式无效，需为有效会话 UUID',
  '不同历史记录共用同一完整 ID，请先核对原始分片',
  '请提供要处理的记忆 id 或 query 关键词',
  '记忆摘要 summary 不能为空',
  '偏好内容 summary 不能为空',
  '项目地图更新 summary 不能为空',
  '工作区名称或路径不能生成多段项目地图',
  '主题页内容 content 不能为空',
  '无效的主题写入模式',
  '主题名无效，无法生成合法文件名',
  '该名称匹配多个主题，请先使用唯一名称',
  '记忆写入参数含可识别凭据，请先移除',
  '主题内容含可识别的凭据，请移除后重试',
  '获取记忆账本写锁超时，请稍后重试',
  '会话索引含损坏行，保留原文件',
  'state.json 格式异常，保留原文件',
  '导入 Markdown 内容不能为空',
  '无法核对已有主题，请检查主题目录后重新预览',
  '预览后出现了同名主题，请重新预览后确认',
  '导入 Markdown 超过 256KB 上限，请分批导入',
  '导入条目数量超过单次 100 条上限，请分批导入',
  '没有可导入的有效条目（请先移除含凭据内容或补充正文）',
  'conversationId 格式无效，需为有效会话标识',
  '会话标识含可识别凭据，请先移除',
  'note 必须为字符串',
  '隐私备注 note 含可识别凭据，请移除后重试',
  '写入内容含可识别凭据，请先移除',
]);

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
        capabilities: { tools: {}, resources: {} },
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
      const toolArgs = params && Object.hasOwn(params, 'arguments') ? params.arguments : {};
      const result = handleToolCall(toolName, toolArgs);
      return sendResult(id, result);
    }

    if (method === 'resources/list') {
      return sendResult(id, {
        resources: [
          {
            uri: DASHBOARD_URI,
            name: '哈基秘书 · 记忆面板',
            description: '哈基秘书跨工作区记忆可视化管理面板',
            mimeType: DASHBOARD_MIME,
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== DASHBOARD_URI) {
        return sendError(id, -32602, '未知资源 URI');
      }
      return sendResult(id, {
        contents: [
          {
            uri: DASHBOARD_URI,
            mimeType: DASHBOARD_MIME,
            text: readDashboardHtml(),
            _meta: {
              ui: {
                prefersBorder: false,
              },
            },
          },
        ],
      });
    }

    return sendError(id, -32601, 'Method not found');
  } catch (err) {
    if (method === 'tools/call') {
      const bizMsg = err instanceof Error && !err.code && PUBLIC_TOOL_ERRORS.has(err.message)
        ? `执行失败：${err.message}`
        : '执行失败，请检查账本及输入参数';
      return sendResult(id, textResult(bizMsg, true));
    }
    return sendError(id, -32603, '内部读取失败');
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
    process.stderr.write('[agy-memory:mcp] JSON 解析失败\n');
  }
});
