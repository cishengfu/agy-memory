import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from './mcp-app-bridge.js';

const TABS = [
  { id: 'memories', label: '记忆流' },
  { id: 'projects', label: '项目地图' },
  { id: 'topics', label: '跨区主题' },
  { id: 'sessions', label: '偏好与会话' },
  { id: 'archive', label: '原话档案' },
  { id: 'audit', label: '清醒梦体检' },
];

const CATEGORY_LABELS = {
  decision: '拍板',
  lesson: '经验/坑',
  architecture: '架构',
  workflow: '流程',
  note: '笔记',
};

function loadPrivacyPref() {
  try {
    return window.sessionStorage?.getItem('agy_memory_privacy') === '1';
  } catch {
    return false;
  }
}

function savePrivacyPref(enabled) {
  try {
    window.sessionStorage?.setItem('agy_memory_privacy', enabled ? '1' : '0');
  } catch {
    // 忽略沙盒环境下无 sessionStorage 异常
  }
}

const state = {
  activeTab: 'memories',
  workspace: '',
  query: '',
  category: '',
  includeForgotten: false,
  includeSuperseded: false,
  privacyMode: loadPrivacyPref(),
  privacyListOpen: false,
  topicViewMode: 'split',
  graphKey: '',
  graphNodes: [],
  graphEdges: [],
  graphHoverSlug: '',
  importOpen: false,
  importText: '',
  importMode: 'auto',
  importWorkspace: 'global',
  importCategory: 'lesson',
  importPreview: null,
  importDraftVersion: 0,
  importLoading: false,
  importCommitting: false,
  snapshot: null,
  selectedTopicSlug: '',
  topicDetail: null,
  auditReport: null,
  lastAuditTime: '',
  dreamStatus: null,
  dreamPreview: null,
  dreamBusy: false,
  dreamPromptOpen: false,
  dreamApiMissing: false,
  loading: true,
  auditLoading: false,
  l3Stats: null,
  l3Result: null,
  l3Loading: false,
  l3Error: '',
  l3LoadSeq: 0,
  l3Book: 'journal',
  l3Query: '',
  l3Workspace: '',
  l3DeviceId: '',
  l3DateFrom: '',
  l3DateTo: '',
  l3ConvId: '',
  l3Page: 1,
  l3ExpandedKeys: new Set(),
  error: '',
  canSendMessage: false,
  toast: '',
  toastTimer: null,
  shellMounted: false,
  searchTimer: null,
  busyIds: new Set(),
  hydratedFromToolResult: false,
  loadSeq: 0,
  fallbackTimer: null,
};

const app = new App({ name: 'agy-memory-dashboard', version: '0.10.0' }, {});

function escapeHtml(raw) {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatShortTime(raw) {
  if (!raw) return '';
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(s)) {
    return `${s.slice(0, 10)} ${s.slice(11, 16)}`;
  }
  return s.slice(0, 16);
}

/**
 * 格式化本地 24 小时制时钟时间（HH:mm:ss），用于展示最近一次体检完成时刻。
 * @param {Date} [date]
 * @returns {string}
 */
function formatClockTime(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function syncL3FilterInputs() {
  const qEl = document.getElementById('l3-query-input');
  const wsEl = document.getElementById('l3-ws-select');
  const devEl = document.getElementById('l3-device-select');
  const fromEl = document.getElementById('l3-date-from');
  const toEl = document.getElementById('l3-date-to');
  if (qEl) state.l3Query = qEl.value.trim();
  if (wsEl) state.l3Workspace = wsEl.value;
  if (devEl) state.l3DeviceId = devEl.value;
  if (fromEl) state.l3DateFrom = fromEl.value;
  if (toEl) state.l3DateTo = toEl.value;
}

/**
 * 判断报错是否由热装升级后后台旧 MCP 常驻进程尚未重启导致（新工具尚未注册）。
 * @param {string} msg
 */
function isMcpToolNotFoundError(msg) {
  return /not found on mcp server|未知工具/i.test(String(msg || ''));
}

async function loadL3Archive(opts = {}) {
  const seq = ++state.l3LoadSeq;
  state.l3Loading = true;
  state.l3Error = '';
  renderContent();
  try {
    const payload = await callAppTool('memory_ui_l3_query', {
      book: state.l3Book,
      ...(state.l3Query ? { query: state.l3Query } : {}),
      ...(state.l3Workspace ? { workspace: state.l3Workspace } : {}),
      ...(state.l3ConvId ? { conversationId: state.l3ConvId } : {}),
      ...(state.l3DeviceId ? { deviceId: state.l3DeviceId } : {}),
      ...(state.l3DateFrom ? { dateFrom: state.l3DateFrom } : {}),
      ...(state.l3DateTo ? { dateTo: state.l3DateTo } : {}),
      page: state.l3Page,
      pageSize: 20,
      includeStats: opts.includeStats ?? !state.l3Stats,
    });
    if (seq !== state.l3LoadSeq) return;
    if (payload?.stats) state.l3Stats = payload.stats;
    state.l3Result = payload?.result || { book: state.l3Book, page: state.l3Page, pageSize: 20, totalMatched: 0, hasMore: false, items: [] };
  } catch (err) {
    if (seq !== state.l3LoadSeq) return;
    state.l3Error = err?.message || '读取 L3 原话档案失败';
  } finally {
    if (seq === state.l3LoadSeq) {
      state.l3Loading = false;
      renderContent();
    }
  }
}

function extractPayload(res) {
  if (!res) return null;
  if (res.structuredContent && typeof res.structuredContent === 'object') {
    return res.structuredContent;
  }
  const text = res.content?.[0]?.text;
  if (typeof text === 'string' && text.trim().startsWith('{')) {
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  return null;
}

function showToast(msg) {
  state.toast = msg;
  if (state.toastTimer) clearTimeout(state.toastTimer);
  renderToast();
  state.toastTimer = setTimeout(() => {
    state.toast = '';
    renderToast();
  }, 2400);
}

function renderToast() {
  const el = document.getElementById('toast-box');
  if (!el) return;
  if (!state.toast) {
    el.className = 'toast hidden';
    el.textContent = '';
  } else {
    el.className = 'toast';
    el.textContent = state.toast;
  }
}

function applyHostCtx(ctx) {
  if (!ctx) return;
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
}

async function callAppTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  if (res?.isError) {
    const errText = res.content?.[0]?.text || `工具 ${name} 调用失败`;
    throw new Error(errText);
  }
  return extractPayload(res);
}

function applySnapshot(snap) {
  state.snapshot = snap || null;
  state.loading = false;
  state.error = '';
  if (snap?.topics?.length > 0) {
    const stillExists = snap.topics.some((t) => t.slug === state.selectedTopicSlug);
    if (!stillExists) {
      state.selectedTopicSlug = snap.topics[0].slug;
      state.topicDetail = null;
    }
  } else {
    state.selectedTopicSlug = '';
    state.topicDetail = null;
  }
}

async function loadSnapshot() {
  const seq = ++state.loadSeq;
  state.loading = true;
  state.error = '';
  renderView();
  try {
    const snap = await callAppTool('memory_ui_snapshot', {
      ...(state.workspace ? { workspace: state.workspace } : {}),
      ...(state.query ? { query: state.query } : {}),
      ...(state.category ? { category: state.category } : {}),
      includeForgotten: state.includeForgotten,
      includeSuperseded: state.includeSuperseded,
    });
    if (seq !== state.loadSeq) return;
    applySnapshot(snap);
  } catch (err) {
    if (seq !== state.loadSeq) return;
    state.error = err?.message || '读取记忆快照失败';
  } finally {
    if (seq === state.loadSeq) {
      state.loading = false;
      renderView();
    }
  }
}

async function openTopic(nameOrSlug) {
  if (!nameOrSlug) return;
  state.activeTab = 'topics';
  renderTabsAndToolbar();
  try {
    const detail = await callAppTool('memory_ui_topic_detail', { name: nameOrSlug });
    if (detail?.found && detail.topic) {
      state.selectedTopicSlug = detail.topic.slug;
      state.topicDetail = detail;
    } else {
      showToast(`主题页「${nameOrSlug}」尚未创建`);
    }
  } catch (err) {
    showToast(err?.message || '读取主题详情失败');
  }
  renderContent();
}

async function loadDreamStatus() {
  try {
    const status = await callAppTool('memory_ui_dream_status', {});
    state.dreamStatus = status || null;
    state.dreamApiMissing = false;
  } catch (err) {
    if (isMcpToolNotFoundError(err?.message)) {
      state.dreamApiMissing = true;
    }
  }
}

async function runMaintenanceAction(dryRun = false) {
  if (state.dreamBusy) return;
  state.dreamBusy = true;
  renderContent();
  try {
    const payload = await callAppTool('memory_ui_maintain', { dryRun: Boolean(dryRun) });
    if (payload?.status) {
      state.dreamStatus = payload.status;
    }
    const res = payload?.result;
    if (dryRun) {
      state.dreamPreview = res || null;
      const s = res?.summary || {};
      const totalItems =
        (s.removedBakCount || 0) +
        (s.removedTmpCount || 0) +
        (s.rotatedLogCount || 0) +
        (s.quarantinedSessionBadLines || 0) +
        (s.prunedConvGuards || 0);
      showToast(totalItems > 0 ? `预演完成：发现 ${totalItems} 项可机械清理` : '预演完成：当前无过期垃圾可清理');
    } else {
      state.dreamPreview = null;
      const s = res?.summary || {};
      showToast(
        `机械保洁完成：释放 ${formatBytes(s.reclaimedBytes || 0)}，语义待办 ${s.dreamQueueActive ?? 0} 项`
      );
      await runAudit({ manual: false });
    }
  } catch (err) {
    if (isMcpToolNotFoundError(err?.message)) {
      state.dreamApiMissing = true;
      showToast('检测到新功能接口，请重载窗口后再试');
    } else {
      showToast(err?.message || '机械保洁执行失败');
    }
  } finally {
    state.dreamBusy = false;
    renderContent();
  }
}

async function runDreamProposalAction(args, successMsg) {
  if (state.dreamBusy) return;
  state.dreamBusy = true;
  renderContent();
  try {
    const payload = await callAppTool('memory_ui_dream_action', args);
    if (payload?.status) {
      state.dreamStatus = payload.status;
    }
    showToast(successMsg);
    await Promise.all([runAudit({ manual: false }), loadSnapshot()]);
  } catch (err) {
    if (isMcpToolNotFoundError(err?.message)) {
      state.dreamApiMissing = true;
      showToast('检测到新功能接口，请重载窗口后再试');
    } else {
      showToast(err?.message || '清醒梦操作失败');
    }
  } finally {
    state.dreamBusy = false;
    renderContent();
  }
}

function buildDreamCleanupPromptText() {
  const scopeText = state.workspace ? `工作区「${state.workspace}」` : '全部跨工作区';
  const activeQueue = (state.dreamStatus?.queue?.items || []).filter((i) => !i.dismissed);
  const hintItems = activeQueue.length > 0
    ? activeQueue.slice(0, 6).map((i) => `- [${i.kind}] ${i.title}`).join('\n')
    : (state.auditReport?.details?.tips || []).slice(0, 5).map((t) => `- ${t}`).join('\n');
  return [
    `请根据哈基秘书的清醒梦体检结果，对${scopeText}做一次语义级整理，并用 memory_dream(action="propose") 生成结构化待审提案（先只出提案草案供我确认，不要直接修改正式账本）：`,
    hintItems || '- 请先调用 memory_dream(action="status") 读取待办清单并起草优化提案。',
  ].join('\n');
}

async function runAudit(opts = {}) {
  if (state.auditLoading) return;
  const manual = Boolean(opts?.manual);
  state.auditLoading = true;
  renderContent();
  try {
    const [report] = await Promise.all([
      callAppTool('memory_ui_audit', {
        ...(state.workspace ? { workspace: state.workspace } : {}),
      }),
      loadDreamStatus(),
    ]);
    if (!report) {
      throw new Error('体检结果为空');
    }
    state.auditReport = report;
    state.lastAuditTime = formatClockTime();
    await loadDreamStatus();
    if (manual) {
      const s = report.summary || {};
      const d = report.details || {};
      const maxChars = s.maxChars || 4500;
      const compactMax = s.compactMaxChars || 2600;
      const pct = Math.min(100, Math.round(((s.injectedChars || 0) / maxChars) * 100));
      const compactPct = Math.min(100, Math.round(((s.compactChars || 0) / compactMax) * 100));
      const compactWarn = s.compactHasTruncation || compactPct >= 85 ? 1 : 0;
      const issueCount =
        (s.staleCount || 0) +
        (s.duplicateCount || 0) +
        (s.danglingCount || 0) +
        (s.forkCount || 0) +
        (s.longChainCount || 0) +
        (s.brokenLinkCount || 0) +
        (s.orphanTopicCount || 0) +
        (s.aliasConflictCount || 0) +
        (s.oversizedTopicCount || 0) +
        (s.parseErrorTopicCount || 0) +
        (s.missingSourceTopicCount || 0) +
        (d.longMemSummaries || []).length +
        (d.longProjectDetails || []).length +
        (d.sectionOverflows || []).length +
        compactWarn;
      if (issueCount > 0) {
        showToast(`体检完成（${state.lastAuditTime}）：预算 ${pct}% · 发现 ${issueCount} 项提示`);
      } else {
        showToast(`体检完成（${state.lastAuditTime}）：账本清爽健康（预算 ${pct}%）`);
      }
    }
  } catch (err) {
    showToast(err?.message || '运行体检失败');
  } finally {
    state.auditLoading = false;
    renderContent();
  }
}

async function toggleForgetMemory(id, undo) {
  if (!id || state.busyIds.has(id)) return;
  state.busyIds.add(id);
  renderContent();
  try {
    const res = await callAppTool('memory_ui_forget', {
      id,
      undo: Boolean(undo),
      ...(undo ? {} : { reason: '面板手动标记别再提' }),
    });
    if (res?.ok) {
      showToast(undo ? '已恢复该条记忆' : '已标记为「别再提」');
      await loadSnapshot();
      if (state.auditReport) {
        await runAudit();
      }
    } else {
      showToast('未找到目标记忆或存在冲突');
    }
  } catch (err) {
    showToast(err?.message || '操作失败');
  } finally {
    state.busyIds.delete(id);
    renderContent();
  }
}

function renderTopicBodyHtml(body, outLinks = []) {
  if (!body) return '<span class="brand-sub">（暂无正文）</span>';
  const linkMap = new Map(outLinks.map((l) => [l.raw.trim(), l]));
  const parts = String(body).split(/(```[\s\S]*?```|`[^`\r\n]*`)/g);
  return parts
    .map((chunk, idx) => {
      if (idx % 2 === 1) {
        return `<code class="mono">${escapeHtml(chunk)}</code>`;
      }
      return escapeHtml(chunk).replace(/\[\[([^\]\r\n]+)\]\]/g, (_, innerEsc) => {
        const rawInner = innerEsc
          .replace(/&amp;/g, '&')
          .replace(/&lt;/g, '<')
          .replace(/&gt;/g, '>')
          .replace(/&quot;/g, '"')
          .replace(/&#39;/g, "'");
        const targetName = rawInner.split('|')[0].split('#')[0].trim();
        const meta = linkMap.get(targetName);
        const exists = meta ? meta.exists : true;
        const targetSlug = meta?.slug || targetName;
        return `<button type="button" class="wikilink-btn${exists ? '' : ' broken'}" data-action="open-topic" data-topic="${escapeHtml(targetSlug)}" title="${exists ? '点击跳转主题页' : '断链：尚未创建该主题页'}">[[${innerEsc}]]</button>`;
      });
    })
    .join('');
}

function mountShell() {
  const root = document.getElementById('root');
  if (!root || state.shellMounted) return;
  state.shellMounted = true;
  root.innerHTML = `
    <header class="header">
      <div class="brand">
        <div class="brand-title-row">
          <h1 class="brand-title">哈基秘书 · AGY Memory</h1>
        </div>
        <div class="brand-sub-row">
          <span class="brand-sub">跨工作区长期记忆、主题双链与清醒梦体检</span>
          <span class="brand-meta-sep" aria-hidden="true">·</span>
          <span id="ledger-path" class="brand-meta" title="">正在加载本地账本...</span>
        </div>
      </div>
      <div class="header-actions">
        <button type="button" id="btn-import-toggle" class="btn">导入 MD</button>
        <button type="button" id="btn-privacy" class="btn" title="录屏或演示时默认模糊敏感正文与 ID，鼠标悬停单项可临时查看">隐私遮罩</button>
        <button type="button" id="btn-refresh" class="btn">刷新</button>
      </div>
    </header>
    <div id="stats-row" class="stats-row"></div>
    <div id="privacy-banner" class="hidden"></div>
    <nav id="tabs-row" class="tabs"></nav>
    <div id="import-drawer" class="import-drawer hidden"></div>
    <div id="toolbar-row" class="toolbar">
      <input id="search-input" class="input search-input" type="search" placeholder="搜索记忆、工作区、标签或主题（支持中文无空格）..." />
      <select id="ws-select" class="select" aria-label="工作区筛选"></select>
      <select id="cat-select" class="select" aria-label="记忆分类筛选">
        <option value="">全部分类</option>
        <option value="decision">拍板 (decision)</option>
        <option value="lesson">经验/坑 (lesson)</option>
        <option value="architecture">架构 (architecture)</option>
        <option value="workflow">流程 (workflow)</option>
        <option value="note">笔记 (note)</option>
      </select>
      <label id="wrap-forgotten" class="check-label"><input id="chk-forgotten" type="checkbox" /> 含已遗忘</label>
      <label id="wrap-superseded" class="check-label"><input id="chk-superseded" type="checkbox" /> 含已替代</label>
    </div>
    <main id="content-area"></main>
    <div id="toast-box" class="toast hidden"></div>
  `;

  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    loadSnapshot();
    if (state.activeTab === 'audit') runAudit({ manual: true });
    if (state.activeTab === 'archive') loadL3Archive({ includeStats: true });
  });

  document.getElementById('btn-privacy')?.addEventListener('click', () => {
    state.privacyMode = !state.privacyMode;
    savePrivacyPref(state.privacyMode);
    syncPrivacyUi();
    showToast(state.privacyMode ? '隐私遮罩已开启（悬停单项可临时查看）' : '隐私遮罩已关闭');
  });

  document.getElementById('btn-import-toggle')?.addEventListener('click', () => {
    state.importOpen = !state.importOpen;
    if (state.importOpen && state.workspace && state.importWorkspace !== state.workspace) {
      state.importWorkspace = state.workspace;
      invalidateImportPreview();
    }
    renderImportDrawer();
  });

  document.getElementById('search-input')?.addEventListener('input', (e) => {
    state.query = e.target.value;
    if (state.searchTimer) clearTimeout(state.searchTimer);
    state.searchTimer = setTimeout(() => {
      loadSnapshot();
    }, 200);
  });

  document.getElementById('ws-select')?.addEventListener('change', (e) => {
    state.workspace = e.target.value;
    loadSnapshot();
    if (state.activeTab === 'audit') runAudit();
  });

  document.getElementById('cat-select')?.addEventListener('change', (e) => {
    state.category = e.target.value;
    loadSnapshot();
  });

  document.getElementById('chk-forgotten')?.addEventListener('change', (e) => {
    state.includeForgotten = Boolean(e.target.checked);
    loadSnapshot();
  });

  document.getElementById('chk-superseded')?.addEventListener('change', (e) => {
    state.includeSuperseded = Boolean(e.target.checked);
    loadSnapshot();
  });

  root.addEventListener('click', async (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const action = target.getAttribute('data-action');

    if (action === 'switch-tab') {
      const nextTab = target.getAttribute('data-tab');
      if (nextTab) {
        state.activeTab = nextTab;
        renderTabsAndToolbar();
        renderContent();
        if (nextTab === 'audit' && !state.auditReport && !state.auditLoading) {
          runAudit();
        }
        if (nextTab === 'archive' && !state.l3Result && !state.l3Loading) {
          loadL3Archive({ includeStats: true });
        }
      }
      return;
    }

    if (action === 'filter-workspace') {
      const ws = target.getAttribute('data-ws') || '';
      state.workspace = ws;
      state.activeTab = 'memories';
      renderTabsAndToolbar();
      loadSnapshot();
      return;
    }

    if (action === 'forget' || action === 'restore') {
      const id = target.getAttribute('data-id');
      await toggleForgetMemory(id, action === 'restore');
      return;
    }

    if (action === 'toggle-privacy-list') {
      state.privacyListOpen = !state.privacyListOpen;
      renderPrivacyBanner();
      return;
    }

    if (action === 'clear-session-privacy') {
      const convId = target.getAttribute('data-id') || '';
      if (!convId || state.busyIds.has(convId)) return;
      state.busyIds.add(convId);
      renderPrivacyBanner();
      try {
        const res = await callAppTool('memory_ui_privacy_clear', { conversationId: convId });
        if (state.snapshot && Array.isArray(res?.privacySessions)) {
          state.snapshot.privacySessions = res.privacySessions;
          if (typeof res.envIncognito === 'boolean') state.snapshot.envIncognito = res.envIncognito;
        }
        showToast('已解除该会话无痕状态');
      } catch (err) {
        showToast(err?.message || '解除无痕失败');
      } finally {
        state.busyIds.delete(convId);
        renderPrivacyBanner();
      }
      return;
    }

    if (action === 'select-topic') {
      const slug = target.getAttribute('data-slug');
      state.selectedTopicSlug = slug || '';
      state.topicDetail = null;
      renderContent();
      return;
    }

    if (action === 'open-topic') {
      const topicName = target.getAttribute('data-topic');
      await openTopic(topicName);
      return;
    }

    if (action === 'copy-id') {
      const val = target.getAttribute('data-id') || '';
      try {
        await navigator.clipboard.writeText(val);
        showToast(`已复制 ID：${val}`);
      } catch {
        showToast(`ID：${val}`);
      }
      return;
    }

    if (action === 'run-audit') {
      await runAudit({ manual: true });
      return;
    }

    if (action === 'topic-view-mode') {
      const mode = target.getAttribute('data-mode');
      if (mode === 'split' || mode === 'graph') {
        state.topicViewMode = mode;
        renderContent();
      }
      return;
    }

    if (action === 'reset-graph') {
      state.graphKey = '';
      renderContent();
      return;
    }

    if (action === 'import-close') {
      state.importOpen = false;
      renderImportDrawer();
      return;
    }

    if (action === 'import-preview') {
      await runImportPreview();
      return;
    }

    if (action === 'import-commit') {
      await runImportCommit();
      return;
    }

    if (action === 'ask-ai-cleanup') {
      if (state.canSendMessage) {
        try {
          const res = await app.sendMessage({
            role: 'user',
            content: [{ type: 'text', text: buildDreamCleanupPromptText() }],
          });
          showToast(res?.isError ? '宿主拒绝发送消息' : '已发送到当前对话');
        } catch (err) {
          showToast(err?.message || '发送失败');
        }
      } else {
        state.dreamPromptOpen = !state.dreamPromptOpen;
        renderContent();
      }
      return;
    }

    if (action === 'copy-dream-prompt') {
      const box = document.getElementById('dream-prompt-textarea');
      const text = box ? box.value : buildDreamCleanupPromptText();
      try {
        await navigator.clipboard.writeText(text);
        showToast('已复制整理指令，粘贴发给知遥即可起草提案');
      } catch {
        if (box) {
          box.focus();
          box.select();
        }
        showToast('请按 Ctrl+C 复制已选中的整理指令');
      }
      return;
    }

    if (action === 'dream-maintain-preview') {
      await runMaintenanceAction(true);
      return;
    }

    if (action === 'dream-maintain-run') {
      await runMaintenanceAction(false);
      return;
    }

    if (action === 'dream-apply-one') {
      const id = target.getAttribute('data-id') || '';
      if (!id) return;
      await runDreamProposalAction({ action: 'apply', proposalIds: [id] }, `已批准落盘提案 ${id}（已建回滚快照）`);
      return;
    }

    if (action === 'dream-apply-all') {
      await runDreamProposalAction({ action: 'apply', applyAll: true }, '已批准落盘全部待审提案（已建回滚快照）');
      return;
    }

    if (action === 'dream-reject-one') {
      const id = target.getAttribute('data-id') || '';
      if (!id) return;
      await runDreamProposalAction({ action: 'reject', proposalIds: [id] }, `已驳回提案 ${id}`);
      return;
    }

    if (action === 'dream-rollback') {
      const snapId = target.getAttribute('data-id') || '';
      await runDreamProposalAction(
        { action: 'rollback', ...(snapId ? { snapshotId: snapId } : {}) },
        '已按快照一键回滚清醒梦改动'
      );
      return;
    }

    if (action === 'view-session-archive') {
      const convId = target.getAttribute('data-id') || '';
      if (!convId) return;
      state.activeTab = 'archive';
      state.l3ConvId = convId;
      state.l3Book = 'journal';
      state.l3Query = '';
      state.l3Workspace = '';
      state.l3DeviceId = '';
      state.l3DateFrom = '';
      state.l3DateTo = '';
      state.l3Page = 1;
      state.l3ExpandedKeys.clear();
      renderTabsAndToolbar();
      loadL3Archive({ includeStats: !state.l3Stats });
      return;
    }

    if (action === 'l3-open-dir') {
      const targetDir = target.getAttribute('data-target') || 'primary';
      try {
        const res = await callAppTool('memory_ui_l3_open_dir', { target: targetDir });
        showToast(res?.path ? `已打开目录：${res.path}` : '已打开归档目录');
      } catch (err) {
        const msg = err?.message || '打开目录失败';
        showToast(
          isMcpToolNotFoundError(msg)
            ? '后台 MCP 进程仍为旧版本（本地文件完好），请重启 Antigravity 后再试'
            : msg
        );
      }
      return;
    }

    if (action === 'l3-copy-path') {
      const pathVal = state.l3Stats?.primaryRoot || '';
      if (!pathVal) return;
      try {
        await navigator.clipboard.writeText(pathVal);
        showToast(`已复制归档路径：${pathVal}`);
      } catch {
        showToast(`归档路径：${pathVal}`);
      }
      return;
    }

    if (action === 'l3-book') {
      const book = target.getAttribute('data-book');
      if (book === 'journal' || book === 'works') {
        syncL3FilterInputs();
        state.l3Book = book;
        state.l3Page = 1;
        state.l3ExpandedKeys.clear();
        loadL3Archive({ includeStats: false });
      }
      return;
    }

    if (action === 'l3-search') {
      syncL3FilterInputs();
      state.l3Page = 1;
      state.l3ExpandedKeys.clear();
      loadL3Archive({ includeStats: false });
      return;
    }

    if (action === 'l3-reset') {
      state.l3Query = '';
      state.l3Workspace = '';
      state.l3DeviceId = '';
      state.l3DateFrom = '';
      state.l3DateTo = '';
      state.l3ConvId = '';
      state.l3Page = 1;
      state.l3ExpandedKeys.clear();
      loadL3Archive({ includeStats: false });
      return;
    }

    if (action === 'l3-clear-conv') {
      state.l3ConvId = '';
      state.l3Page = 1;
      state.l3ExpandedKeys.clear();
      loadL3Archive({ includeStats: false });
      return;
    }

    if (action === 'l3-toggle-expand') {
      const key = target.getAttribute('data-key') || '';
      if (!key) return;
      if (state.l3ExpandedKeys.has(key)) {
        state.l3ExpandedKeys.delete(key);
      } else {
        state.l3ExpandedKeys.add(key);
      }
      renderContent();
      return;
    }

    if (action === 'l3-page') {
      const dir = target.getAttribute('data-dir');
      if (dir === 'prev' && state.l3Page > 1) {
        state.l3Page -= 1;
        state.l3ExpandedKeys.clear();
        loadL3Archive({ includeStats: false });
      } else if (dir === 'next' && state.l3Result?.hasMore) {
        state.l3Page += 1;
        state.l3ExpandedKeys.clear();
        loadL3Archive({ includeStats: false });
      }
      return;
    }

    if (action === 'l3-ask-ai') {
      if (!state.canSendMessage) return;
      const convId = target.getAttribute('data-id') || '';
      const ws = target.getAttribute('data-ws') || '';
      if (!convId) return;
      try {
        const res = await app.sendMessage({
          role: 'user',
          content: [
            {
              type: 'text',
              text: `请调用 memory_recall(conversationId="${convId}", books="works"${ws ? `, workspace="${ws}"` : ''}) 深查该会话的完整工具调用与思考过程，帮我定位关键细节。`,
            },
          ],
        });
        showToast(res?.isError ? '宿主拒绝发送消息' : '已发送到当前对话');
      } catch (err) {
        showToast(err?.message || '发送失败');
      }
    }
  });
}

function syncPrivacyUi() {
  const root = document.getElementById('root');
  if (root) {
    root.className = `app-shell${state.privacyMode ? ' privacy-mode' : ''}`;
  }
  const btn = document.getElementById('btn-privacy');
  if (btn) {
    btn.className = `btn${state.privacyMode ? ' btn-primary' : ''}`;
    btn.textContent = state.privacyMode ? '隐私遮罩：开' : '隐私遮罩';
  }
}

function renderPrivacyBanner() {
  const el = document.getElementById('privacy-banner');
  if (!el) return;
  const list = state.snapshot?.privacySessions || [];
  const envOn = Boolean(state.snapshot?.envIncognito);
  if (!envOn && list.length === 0) {
    state.privacyListOpen = false;
    el.className = 'hidden';
    el.innerHTML = '';
    return;
  }
  el.className = 'privacy-banner';
  const rowsHtml = state.privacyListOpen && list.length > 0
    ? `<div class="privacy-banner-list">${list
        .map((it) => {
          const mode = it.incognito ? '完全无痕' : it.skipInject ? '仅禁注入' : '仅禁归档';
          const busy = state.busyIds.has(it.conversationId);
          return `<div class="privacy-banner-row"><div class="meta-row"><span class="mono" title="${escapeHtml(it.conversationId)}">${escapeHtml(it.conversationId.slice(0, 12))}</span><span class="badge badge-warn">${mode}</span>${it.note ? `<span class="brand-sub">${escapeHtml(it.note)}</span>` : ''}<span class="brand-sub">${escapeHtml(formatShortTime(it.updatedAt))}</span></div><button type="button" class="btn btn-sm" data-action="clear-session-privacy" data-id="${escapeHtml(it.conversationId)}" ${busy ? 'disabled' : ''}>一键解除</button></div>`;
        })
        .join('')}</div>`
    : '';
  el.innerHTML = `
    <div class="privacy-banner-row">
      <div class="meta-row">
        <span class="badge badge-warn">无痕开关</span>
        ${envOn ? '<span class="badge badge-danger">环境变量全局无痕已开启</span>' : ''}
        ${list.length > 0 ? `<span>当前 <strong>${list.length}</strong> 个会话处于隐私/无痕状态</span>` : '<span>当前进程受 AGY_MEMORY_INCOGNITO 环境变量静默保护</span>'}
      </div>
      ${list.length > 0 ? `<button type="button" class="btn btn-sm" data-action="toggle-privacy-list">${state.privacyListOpen ? '收起列表' : '查看/解除'}</button>` : ''}
    </div>
    ${rowsHtml}
  `;
}

function invalidateImportPreview() {
  state.importDraftVersion += 1;
  state.importPreview = null;
  const drawer = document.getElementById('import-drawer');
  drawer?.querySelector('.import-preview-box')?.remove();
  const commit = drawer?.querySelector('[data-action="import-commit"]');
  if (commit) commit.disabled = true;
}

function renderImportDrawer() {
  const el = document.getElementById('import-drawer');
  const toggleBtn = document.getElementById('btn-import-toggle');
  if (toggleBtn) {
    toggleBtn.className = `btn${state.importOpen ? ' btn-primary' : ''}`;
  }
  if (!el) return;
  if (!state.importOpen) {
    el.className = 'import-drawer hidden';
    return;
  }
  el.className = 'import-drawer';

  const workspaces = ['global', ...(state.snapshot?.workspaces || []).filter((w) => w !== 'global')];
  const wsOptions = workspaces
    .map(
      (w) =>
        `<option value="${escapeHtml(w)}"${w === state.importWorkspace ? ' selected' : ''}>${escapeHtml(w)}</option>`
    )
    .join('');

  const p = state.importPreview;
  let previewHtml = '';
  if (p) {
    if (p.resolvedMode === 'topic' && p.topic) {
      const t = p.topic;
      previewHtml = `
        <div class="import-preview-box">
          <div class="meta-row">
            <span class="badge badge-accent">主题页模式</span>
            <strong>[[${escapeHtml(t.name)}]]</strong>
            ${t.willOverwrite ? `<span class="badge badge-warn">将覆盖已有主题「${escapeHtml(t.existingTitle)}」（保留 .bak）</span>` : '<span class="badge badge-ok">新建主题页</span>'}
            ${t.hasSecret ? '<span class="badge badge-danger">含可疑凭据，已阻断导入</span>' : ''}
          </div>
          ${(t.outLinks || []).length ? `<div class="brand-sub" style="margin-top:4px;">识别双链：${t.outLinks.map((l) => `[[${escapeHtml(l.raw)}]]`).join(' ')}</div>` : ''}
          <div class="topic-body" style="max-height:140px;overflow:auto;">${escapeHtml(t.content)}</div>
        </div>
      `;
    } else if (p.resolvedMode === 'memories') {
      const itemsHtml = (p.items || [])
        .map(
          (it, idx) => `
          <div class="import-preview-item${it.hasSecret ? ' blocked' : ''}">
            <div class="meta-row">
              <span class="badge">#${idx + 1}</span>
              <span class="badge badge-accent">${escapeHtml(it.workspace)}</span>
              <span class="badge">${escapeHtml(CATEGORY_LABELS[it.category] || it.category)}</span>
              ${(it.tags || []).map((tg) => `<span class="badge">#${escapeHtml(tg)}</span>`).join('')}
              ${it.hasSecret ? '<span class="badge badge-danger">含可疑凭据（提交时跳过）</span>' : ''}
            </div>
            <div style="margin-top:4px;font-weight:600;">${escapeHtml(it.summary)}</div>
            ${it.detail ? `<div class="brand-sub" style="margin-top:2px;white-space:pre-wrap;">${escapeHtml(it.detail)}</div>` : ''}
          </div>
        `
        )
        .join('');
      previewHtml = `
        <div class="import-preview-box">
          <div class="meta-row">
            <span class="badge badge-accent">批量记忆模式</span>
            <span class="badge badge-ok">可导入 ${p.validCount} 条</span>
            ${p.secretBlockedCount > 0 ? `<span class="badge badge-danger">凭据拦截 ${p.secretBlockedCount} 条</span>` : ''}
            ${p.truncatedCount > 0 ? `<span class="badge badge-warn">超单次百条上限已截断 ${p.truncatedCount} 条</span>` : ''}
          </div>
          <div class="import-preview-list">${itemsHtml || '<div class="brand-sub">未解析出有效记忆条目。</div>'}</div>
        </div>
      `;
    }
  }

  const canCommit = Boolean(p && p.validCount > 0 && !state.importCommitting && !state.importLoading);
  el.innerHTML = `
    <div class="import-head">
      <div class="meta-row">
        <strong>Markdown 导入</strong>
        <span class="brand-sub">支持跨区主题页（Frontmatter / [[双链]]）或记忆列表（- 列表 / ## 小节）</span>
      </div>
      <div class="meta-row">
        <input type="file" id="import-file-input" accept=".md,.markdown,.txt" style="font-size:11.5px;max-width:210px;" />
        <button type="button" class="btn btn-sm" data-action="import-close">收起</button>
      </div>
    </div>
    <textarea id="import-textarea" class="textarea" placeholder="在此粘贴 Markdown 内容，或点击右上角选择本地 .md 文件（单次上限 256KB / 100 条）...">${escapeHtml(state.importText)}</textarea>
    <div class="import-controls">
      <select id="import-mode-select" class="select" aria-label="导入模式">
        <option value="auto"${state.importMode === 'auto' ? ' selected' : ''}>自动识别模式</option>
        <option value="memories"${state.importMode === 'memories' ? ' selected' : ''}>批量导入记忆条目</option>
        <option value="topic"${state.importMode === 'topic' ? ' selected' : ''}>导入为跨区主题页</option>
      </select>
      <select id="import-ws-select" class="select" aria-label="默认工作区">${wsOptions}</select>
      <select id="import-cat-select" class="select" aria-label="默认记忆分类">
        <option value="lesson"${state.importCategory === 'lesson' ? ' selected' : ''}>经验/坑 (lesson)</option>
        <option value="decision"${state.importCategory === 'decision' ? ' selected' : ''}>拍板 (decision)</option>
        <option value="architecture"${state.importCategory === 'architecture' ? ' selected' : ''}>架构 (architecture)</option>
        <option value="workflow"${state.importCategory === 'workflow' ? ' selected' : ''}>流程 (workflow)</option>
        <option value="note"${state.importCategory === 'note' ? ' selected' : ''}>笔记 (note)</option>
      </select>
      <button type="button" class="btn" data-action="import-preview" ${state.importLoading ? 'disabled' : ''}>${state.importLoading ? '解析中...' : '解析预览'}</button>
      <button type="button" class="btn btn-primary" data-action="import-commit" ${canCommit ? '' : 'disabled'}>${state.importCommitting ? '导入中...' : '确认导入'}</button>
    </div>
    ${previewHtml}
  `;

  document.getElementById('import-textarea')?.addEventListener('input', (e) => {
    state.importText = e.target.value;
    invalidateImportPreview();
  });
  document.getElementById('import-mode-select')?.addEventListener('change', (e) => {
    state.importMode = e.target.value;
    invalidateImportPreview();
  });
  document.getElementById('import-ws-select')?.addEventListener('change', (e) => {
    state.importWorkspace = e.target.value;
    invalidateImportPreview();
  });
  document.getElementById('import-cat-select')?.addEventListener('change', (e) => {
    state.importCategory = e.target.value;
    invalidateImportPreview();
  });
  document.getElementById('import-file-input')?.addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (file.size > 256 * 1024) {
      showToast('所选文件超过 256KB 上限，请拆分后导入');
      return;
    }
    invalidateImportPreview();
    const version = state.importDraftVersion;
    const reader = new FileReader();
    reader.onload = () => {
      if (version !== state.importDraftVersion) return;
      state.importText = String(reader.result || '');
      invalidateImportPreview();
      renderImportDrawer();
      showToast(`已读取文件：${file.name}`);
    };
    reader.readAsText(file, 'utf8');
  });
}

async function runImportPreview() {
  const textarea = document.getElementById('import-textarea');
  if (textarea) state.importText = textarea.value;
  if (!state.importText.trim()) {
    showToast('请先粘贴 Markdown 内容或选择本地 .md 文件');
    return;
  }
  const version = state.importDraftVersion;
  state.importLoading = true;
  renderImportDrawer();
  try {
    const preview = await callAppTool('memory_ui_import_preview', {
      markdown: state.importText,
      mode: state.importMode,
      defaultWorkspace: state.importWorkspace,
      defaultCategory: state.importCategory,
    });
    if (version !== state.importDraftVersion) return;
    state.importPreview = preview;
    if (preview?.validCount === 0) {
      showToast('未发现可导入的有效内容（请检查凭据告警或正文）');
    }
  } catch (err) {
    if (version === state.importDraftVersion) showToast(err?.message || '解析预览失败');
  } finally {
    state.importLoading = false;
    renderImportDrawer();
  }
}

async function runImportCommit() {
  const p = state.importPreview;
  if (!p || p.validCount <= 0 || state.importCommitting) return;
  const version = state.importDraftVersion;
  state.importCommitting = true;
  renderImportDrawer();
  try {
    const args =
      p.resolvedMode === 'topic'
        ? { mode: 'topic', topic: p.topic }
        : { mode: 'memories', items: (p.items || []).filter((it) => !it.hasSecret) };
    const res = await callAppTool('memory_ui_import_commit', args);
    const msg =
      res?.mode === 'topic'
        ? `已导入跨区主题页 [[${res.results?.[0]?.title || p.topic?.name}]]`
        : `已成功导入 ${res?.importedCount || 0} 条记忆${res?.skippedSecrets ? `（跳过 ${res.skippedSecrets} 条含凭据条目）` : ''}`;
    showToast(msg);
    if (version === state.importDraftVersion) {
      state.importOpen = false;
      state.importText = '';
      invalidateImportPreview();
      if (res?.mode === 'topic' && res.results?.[0]?.slug) {
        state.activeTab = 'topics';
        state.selectedTopicSlug = res.results[0].slug;
      }
    }
    await loadSnapshot();
  } catch (err) {
    showToast(err?.message || '导入落盘失败');
  } finally {
    state.importCommitting = false;
    renderImportDrawer();
  }
}

function renderTabsAndToolbar() {
  mountShell();
  syncPrivacyUi();
  if (state.importOpen && document.activeElement?.id !== 'import-textarea') {
    renderImportDrawer();
  } else {
    const toggleBtn = document.getElementById('btn-import-toggle');
    if (toggleBtn) toggleBtn.className = `btn${state.importOpen ? ' btn-primary' : ''}`;
  }
  const snap = state.snapshot;
  const ledgerEl = document.getElementById('ledger-path');
  if (ledgerEl && snap?.dataDir) {
    ledgerEl.textContent = `账本：${snap.dataDir}`;
    ledgerEl.title = `账本位置：${snap.dataDir}`;
  }

  const statsEl = document.getElementById('stats-row');
  if (statsEl && snap?.stats) {
    const s = snap.stats;
    statsEl.innerHTML = `
      <span class="stat-pill">活跃记忆 <strong>${s.activeMemoryCount}</strong></span>
      <span class="stat-pill">项目地图 <strong>${s.projectCount}</strong></span>
      <span class="stat-pill">跨区主题 <strong>${s.topicCount}</strong></span>
      <span class="stat-pill">长期偏好 <strong>${s.preferenceCount}</strong></span>
      <span class="stat-pill">会话索引 <strong>${s.sessionCount}</strong></span>
      ${s.forgottenCount > 0 ? `<span class="stat-pill">已遗忘 <strong>${s.forgottenCount}</strong></span>` : ''}
      ${s.badMemoryLines > 0 ? `<span class="stat-pill badge-warn">损坏行 <strong>${s.badMemoryLines}</strong></span>` : ''}
    `;
  }
  renderPrivacyBanner();

  const tabsEl = document.getElementById('tabs-row');
  if (tabsEl) {
    tabsEl.innerHTML = TABS.map(
      (t) =>
        `<button type="button" class="tab-btn${state.activeTab === t.id ? ' active' : ''}" data-action="switch-tab" data-tab="${t.id}">${t.label}</button>`
    ).join('');
  }

  const toolbarEl = document.getElementById('toolbar-row');
  const hideTopToolbar = state.activeTab === 'audit' || state.activeTab === 'archive';
  if (toolbarEl) {
    toolbarEl.className = hideTopToolbar ? 'toolbar hidden' : 'toolbar';
  }

  const searchEl = document.getElementById('search-input');
  if (searchEl && searchEl.value !== state.query && document.activeElement !== searchEl) {
    searchEl.value = state.query;
  }

  const wsSelect = document.getElementById('ws-select');
  if (wsSelect) {
    const list = snap?.workspaces || [];
    const options = ['<option value="">全部工作区</option>'].concat(
      list.map(
        (w) =>
          `<option value="${escapeHtml(w)}"${w === state.workspace ? ' selected' : ''}>${escapeHtml(w)}</option>`
      )
    );
    wsSelect.innerHTML = options.join('');
    wsSelect.value = state.workspace;
  }

  const showMemFilters = state.activeTab === 'memories';
  const catEl = document.getElementById('cat-select');
  const fWrap = document.getElementById('wrap-forgotten');
  const sWrap = document.getElementById('wrap-superseded');
  if (catEl) {
    catEl.className = showMemFilters ? 'select' : 'select hidden';
    catEl.value = state.category;
  }
  if (fWrap) fWrap.className = showMemFilters ? 'check-label' : 'check-label hidden';
  if (sWrap) sWrap.className = showMemFilters ? 'check-label' : 'check-label hidden';
}

function renderMemoriesTab(snap) {
  const list = snap?.memories || [];
  if (list.length === 0) {
    return '<div class="empty-box">当前筛选条件下暂无记忆条目。</div>';
  }
  return `<div class="list">${list
    .map((m) => {
      const catLabel = CATEGORY_LABELS[m.category] || m.category;
      const busy = state.busyIds.has(m.id);
      const isMuted = m.forgotten || Boolean(m.supersededBy);
      const tagsHtml = (m.tags || [])
        .map((tag) => `<span class="badge">#${escapeHtml(tag)}</span>`)
        .join('');
      return `
        <article class="card${isMuted ? ' muted' : ''}">
          <div class="card-head">
            <div class="meta-row">
              <span class="badge badge-accent">${escapeHtml(m.workspace)}</span>
              <span class="badge">${escapeHtml(catLabel)}</span>
              ${m.forgotten ? '<span class="badge badge-danger">已遗忘</span>' : ''}
              ${m.supersededBy ? `<span class="badge badge-warn">已被 ${escapeHtml(m.supersededBy)} 替代</span>` : ''}
              ${m.supersedes ? `<span class="badge badge-ok">更正自 ${escapeHtml(m.supersedes)}</span>` : ''}
            </div>
            <div>
              ${
                m.forgotten
                  ? `<button type="button" class="btn btn-sm" data-action="restore" data-id="${escapeHtml(m.id)}" ${busy ? 'disabled' : ''}>恢复</button>`
                  : `<button type="button" class="btn btn-sm btn-danger" data-action="forget" data-id="${escapeHtml(m.id)}" ${busy ? 'disabled' : ''}>别再提</button>`
              }
            </div>
          </div>
          <p class="card-title">${escapeHtml(m.summary)}</p>
          ${m.detail ? `<p class="card-detail">${escapeHtml(m.detail)}</p>` : ''}
          <div class="card-foot">
            <div class="meta-row">${tagsHtml}</div>
            <div class="meta-row">
              <span class="mono">${escapeHtml(m.id)}</span>
              <span>· ${escapeHtml(formatShortTime(m.ts))}</span>
            </div>
          </div>
        </article>
      `;
    })
    .join('')}</div>`;
}

function renderProjectsTab(snap) {
  const list = snap?.projects || [];
  if (list.length === 0) {
    return '<div class="empty-box">当前筛选条件下暂无项目地图记录。</div>';
  }
  return `<div class="list">${list
    .map(
      (p) => `
      <article class="card">
        <div class="card-head">
          <div class="meta-row">
            <span class="badge badge-accent">${escapeHtml(p.workspace)}</span>
            ${p.updatedAt ? `<span class="badge">更新：${escapeHtml(p.updatedAt)}</span>` : ''}
          </div>
          <button type="button" class="btn btn-sm" data-action="filter-workspace" data-ws="${escapeHtml(p.workspace)}">查看该区记忆</button>
        </div>
        <p class="card-title">${escapeHtml(p.summary || '（暂无现状描述）')}</p>
        ${p.detail ? `<p class="card-detail">${escapeHtml(p.detail)}</p>` : ''}
        ${p.workspacePath ? `<div class="card-foot"><span class="mono">${escapeHtml(p.workspacePath)}</span></div>` : ''}
      </article>
    `
    )
    .join('')}</div>`;
}

function renderTopicsTab(snap) {
  const topics = snap?.topics || [];
  if (topics.length === 0) {
    return '<div class="empty-box">暂无跨区主题页（可在对话中让助手用 memory_topic 沉淀跨工作区共性专题）。</div>';
  }

  const active = topics.find((t) => t.slug === state.selectedTopicSlug) || topics[0];
  const detailObj =
    state.topicDetail?.found && state.topicDetail.topic?.slug === active.slug
      ? state.topicDetail
      : null;
  const viewTopic = detailObj?.topic || active;
  const outLinks = detailObj?.resolvedOutLinks || active.outLinks || [];
  const inLinks = detailObj?.inLinks || active.inLinks || [];
  const relatedMemories = detailObj?.relatedMemories || [];

  const listHtml = topics
    .map(
      (t) => `
      <button type="button" class="topic-item${t.slug === active.slug ? ' active' : ''}" data-action="select-topic" data-slug="${escapeHtml(t.slug)}">
        <div class="meta-row">
          ${t.pin ? '<span class="badge badge-accent">置顶</span>' : ''}
          <strong>${escapeHtml(t.title)}</strong>
        </div>
        <div class="brand-sub" style="margin-top:4px;">
          入链 ${t.inLinks.length} · 出链 ${t.outLinks.length}${t.workspaces.length ? ` · ${escapeHtml(t.workspaces.join(', '))}` : ''}
        </div>
      </button>
    `
    )
    .join('');

  const outHtml = outLinks.length
    ? `<div class="section-title">出链（[[双链]]）</div><div class="link-pills">${outLinks
        .map(
          (l) =>
            `<button type="button" class="wikilink-btn${l.exists ? '' : ' broken'}" data-action="open-topic" data-topic="${escapeHtml(l.slug)}">[[${escapeHtml(l.title)}]]${l.exists ? '' : ' ⚠️断链'}</button>`
        )
        .join('')}</div>`
    : '';

  const inHtml = inLinks.length
    ? `<div class="section-title">反向入链</div><div class="link-pills">${inLinks
        .map(
          (l) =>
            `<button type="button" class="wikilink-btn" data-action="open-topic" data-topic="${escapeHtml(l.slug)}">[[${escapeHtml(l.title)}]]</button>`
        )
        .join('')}</div>`
    : '';

  const relMemHtml = relatedMemories.length
    ? `<div class="section-title">标签关联记忆</div><div class="list">${relatedMemories
        .map(
          (m) => `
          <div class="card">
            <div class="meta-row">
              <span class="badge badge-accent">${escapeHtml(m.workspace)}</span>
              <span class="mono">${escapeHtml(m.id)}</span>
            </div>
            <p class="card-title" style="margin-top:4px;">${escapeHtml(m.summary)}</p>
          </div>`
        )
        .join('')}</div>`
    : '';

  const viewBarHtml = `
    <div class="topic-view-bar">
      <div class="meta-row">
        <button type="button" class="btn btn-sm${state.topicViewMode === 'split' ? ' btn-primary' : ''}" data-action="topic-view-mode" data-mode="split">列表详情</button>
        <button type="button" class="btn btn-sm${state.topicViewMode === 'graph' ? ' btn-primary' : ''}" data-action="topic-view-mode" data-mode="graph">✨ 双链星图</button>
        ${state.topicViewMode === 'graph' ? '<button type="button" class="btn btn-sm" data-action="reset-graph">重置布局</button>' : ''}
      </div>
      ${
        state.topicViewMode === 'graph'
          ? `<div class="graph-legend">
              <span><i class="legend-dot" style="background:var(--accent)"></i>置顶/普通主题</span>
              <span><i class="legend-dot" style="background:var(--fg-3)"></i>孤儿页</span>
              <span><i class="legend-dot" style="background:var(--warn)"></i>断链未建页</span>
            </div>`
          : ''
      }
    </div>
  `;

  const detailCardHtml = `
    <section class="card">
      <div class="card-head">
        <div>
          <h2 class="card-title" style="font-size:15px;">[[${escapeHtml(viewTopic.title)}]]</h2>
          <div class="meta-row">
            ${viewTopic.pin ? '<span class="badge badge-accent">📌 置顶</span>' : ''}
            ${viewTopic.updated ? `<span class="badge">更新：${escapeHtml(viewTopic.updated)}</span>` : ''}
            ${(viewTopic.workspaces || []).map((w) => `<span class="badge">${escapeHtml(w)}</span>`).join('')}
            ${(viewTopic.aliases || []).map((a) => `<span class="badge">别名:${escapeHtml(a)}</span>`).join('')}
            ${viewTopic.parseError ? '<span class="badge badge-warn">Frontmatter 异常</span>' : ''}
          </div>
        </div>
        <button type="button" class="btn btn-sm" data-action="open-topic" data-topic="${escapeHtml(viewTopic.slug)}">加载关联记忆</button>
      </div>
      <div class="topic-body">${renderTopicBodyHtml(viewTopic.body, outLinks)}</div>
      ${outHtml}
      ${inHtml}
      ${relMemHtml}
    </section>
  `;

  if (state.topicViewMode === 'graph') {
    return `
      ${viewBarHtml}
      <div id="topic-graph-wrap" class="topic-graph-wrap">
        <canvas id="topic-graph-canvas" class="topic-graph-canvas"></canvas>
        <div id="topic-graph-tip" class="graph-tooltip hidden"></div>
      </div>
      ${detailCardHtml}
    `;
  }

  return `
    ${viewBarHtml}
    <div class="topics-layout">
      <div>${listHtml}</div>
      ${detailCardHtml}
    </div>
  `;
}

function buildAndLayoutTopicGraph(topics, width, height) {
  const key =
    topics.map((t) => `${t.slug}:${(t.outLinks || []).map((l) => l.slug).join(',')}`).join('|') +
    `|${width}x${height}`;
  if (state.graphKey === key && state.graphNodes.length > 0) {
    return;
  }

  const nodeMap = new Map();
  const nodes = [];
  for (const t of topics) {
    const node = {
      slug: t.slug,
      title: t.title,
      pin: Boolean(t.pin),
      inCount: (t.inLinks || []).length,
      outCount: (t.outLinks || []).length,
      isBroken: false,
      x: width / 2,
      y: height / 2,
      vx: 0,
      vy: 0,
    };
    nodeMap.set(t.slug, node);
    nodes.push(node);
  }

  const edges = [];
  const edgeSet = new Set();
  for (const t of topics) {
    for (const l of t.outLinks || []) {
      const targetSlug = l.slug;
      if (!targetSlug || targetSlug === t.slug) continue;
      if (!nodeMap.has(targetSlug)) {
        const brokenNode = {
          slug: targetSlug,
          title: l.title || l.raw || targetSlug,
          pin: false,
          inCount: 1,
          outCount: 0,
          isBroken: true,
          x: width / 2,
          y: height / 2,
          vx: 0,
          vy: 0,
        };
        nodeMap.set(targetSlug, brokenNode);
        nodes.push(brokenNode);
      }
      const ek = `${t.slug}->${targetSlug}`;
      if (!edgeSet.has(ek)) {
        edgeSet.add(ek);
        edges.push({ from: t.slug, to: targetSlug, broken: !l.exists });
      }
    }
  }

  const n = nodes.length;
  const cx = width / 2;
  const cy = height / 2;
  const radius = Math.max(48, Math.min(width, height) * 0.34);
  for (let i = 0; i < n; i++) {
    const angle = (Math.PI * 2 * i) / Math.max(1, n) - Math.PI / 2;
    nodes[i].x = n === 1 ? cx : cx + Math.cos(angle) * radius;
    nodes[i].y = n === 1 ? cy : cy + Math.sin(angle) * radius;
  }

  // 轻量确定性力导向迭代（60 步，无持续动画循环）
  if (n > 1) {
    const pad = 34;
    const idealLen = Math.min(130, Math.max(70, Math.min(width, height) * 0.28));
    for (let step = 0; step < 60; step++) {
      for (const node of nodes) {
        node.vx = 0;
        node.vy = 0;
      }
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          const a = nodes[i];
          const b = nodes[j];
          const dx = b.x - a.x || 0.5;
          const dy = b.y - a.y || 0.5;
          const distSq = Math.max(120, dx * dx + dy * dy);
          const dist = Math.sqrt(distSq);
          const rep = 2200 / distSq;
          const fx = (dx / dist) * rep;
          const fy = (dy / dist) * rep;
          a.vx -= fx;
          a.vy -= fy;
          b.vx += fx;
          b.vy += fy;
        }
      }
      for (const e of edges) {
        const a = nodeMap.get(e.from);
        const b = nodeMap.get(e.to);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
        const force = (dist - idealLen) * 0.05;
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
      for (const node of nodes) {
        node.vx += (cx - node.x) * 0.02;
        node.vy += (cy - node.y) * 0.02;
        node.x = Math.max(pad, Math.min(width - pad, node.x + Math.max(-14, Math.min(14, node.vx))));
        node.y = Math.max(pad, Math.min(height - pad, node.y + Math.max(-14, Math.min(14, node.vy))));
      }
    }
  }

  state.graphKey = key;
  state.graphNodes = nodes;
  state.graphEdges = edges;
}

function drawTopicGraph(canvas) {
  if (!canvas) return;
  const wrap = canvas.parentElement;
  const width = Math.max(280, wrap?.clientWidth || 680);
  const height = Math.max(260, wrap?.clientHeight || 340);
  const dpr = Math.min(window.devicePixelRatio || 1, 2);

  if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
  }

  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  ctx.save();
  ctx.scale(dpr, dpr);

  const cs = getComputedStyle(document.documentElement);
  const colBg = cs.getPropertyValue('--bg-2').trim() || '#1a1f29';
  const colFg = cs.getPropertyValue('--fg-1').trim() || '#eef2f8';
  const colMuted = cs.getPropertyValue('--fg-3').trim() || '#7f8ca1';
  const colBorder = cs.getPropertyValue('--bd-1').trim() || '#2d3646';
  const colAccent = cs.getPropertyValue('--accent').trim() || '#60a5fa';
  const colWarn = cs.getPropertyValue('--warn').trim() || '#fbbf24';

  ctx.fillStyle = colBg;
  ctx.fillRect(0, 0, width, height);

  const nodeMap = new Map(state.graphNodes.map((n) => [n.slug, n]));
  const focusSlug = state.graphHoverSlug || state.selectedTopicSlug;
  const neighborSlugs = new Set();
  if (focusSlug) {
    neighborSlugs.add(focusSlug);
    for (const e of state.graphEdges) {
      if (e.from === focusSlug) neighborSlugs.add(e.to);
      if (e.to === focusSlug) neighborSlugs.add(e.from);
    }
  }

  // 绘制双链连线
  for (const e of state.graphEdges) {
    const a = nodeMap.get(e.from);
    const b = nodeMap.get(e.to);
    if (!a || !b) continue;
    const activeEdge = focusSlug && (e.from === focusSlug || e.to === focusSlug);
    ctx.save();
    ctx.beginPath();
    if (e.broken) ctx.setLineDash([4, 4]);
    ctx.moveTo(a.x, a.y);
    ctx.lineTo(b.x, b.y);
    ctx.strokeStyle = activeEdge ? (e.broken ? colWarn : colAccent) : colBorder;
    ctx.globalAlpha = focusSlug ? (activeEdge ? 0.9 : 0.22) : 0.55;
    ctx.lineWidth = activeEdge ? 2 : 1.2;
    ctx.stroke();
    ctx.restore();
  }

  // 绘制星图节点与标题
  ctx.font = '11.5px -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif';
  ctx.textAlign = 'center';
  for (const node of state.graphNodes) {
    const isSelected = node.slug === state.selectedTopicSlug;
    const isHover = node.slug === state.graphHoverSlug;
    const isNear = !focusSlug || neighborSlugs.has(node.slug);
    const isOrphan = !node.isBroken && node.inCount === 0 && node.outCount === 0 && !node.pin;
    const r = node.isBroken ? 6 : node.pin ? 10 : Math.min(11, 7 + (node.inCount + node.outCount) * 0.6);

    ctx.save();
    ctx.globalAlpha = isNear ? 1 : 0.35;

    if (isSelected || isHover || node.pin) {
      ctx.beginPath();
      ctx.arc(node.x, node.y, r + 4, 0, Math.PI * 2);
      ctx.fillStyle = node.isBroken ? colWarn : colAccent;
      ctx.globalAlpha = isSelected || isHover ? 0.28 : 0.14;
      ctx.fill();
      ctx.globalAlpha = isNear ? 1 : 0.35;
    }

    ctx.beginPath();
    ctx.arc(node.x, node.y, r, 0, Math.PI * 2);
    ctx.fillStyle = node.isBroken ? colBg : isOrphan ? colMuted : colAccent;
    ctx.fill();
    ctx.lineWidth = isSelected ? 2.2 : 1.5;
    ctx.strokeStyle = node.isBroken ? colWarn : isSelected ? colFg : colBg;
    if (node.isBroken) ctx.setLineDash([3, 2]);
    ctx.stroke();
    ctx.setLineDash([]);

    const label = node.title.length > 14 ? `${node.title.slice(0, 13)}…` : node.title;
    ctx.fillStyle = isSelected || isHover ? colFg : colMuted;
    ctx.fillText(label, node.x, node.y + r + 13);
    ctx.restore();
  }

  ctx.restore();
}

function initTopicGraph(topics) {
  const wrap = document.getElementById('topic-graph-wrap');
  const canvas = document.getElementById('topic-graph-canvas');
  const tipEl = document.getElementById('topic-graph-tip');
  if (!wrap || !canvas || !topics?.length) return;

  const width = Math.max(280, wrap.clientWidth || 680);
  const height = Math.max(260, wrap.clientHeight || 340);
  buildAndLayoutTopicGraph(topics, width, height);
  drawTopicGraph(canvas);

  const findHit = (x, y) => {
    for (let i = state.graphNodes.length - 1; i >= 0; i--) {
      const node = state.graphNodes[i];
      const dx = x - node.x;
      const dy = y - node.y;
      if (dx * dx + dy * dy <= 16 * 16) return node;
    }
    return null;
  };

  let draggingNode = null;
  let downX = 0;
  let downY = 0;
  let moved = false;

  const toLocal = (evt) => {
    const rect = canvas.getBoundingClientRect();
    return { x: evt.clientX - rect.left, y: evt.clientY - rect.top };
  };

  canvas.onpointerdown = (evt) => {
    const pt = toLocal(evt);
    const hit = findHit(pt.x, pt.y);
    if (!hit) return;
    draggingNode = hit;
    downX = pt.x;
    downY = pt.y;
    moved = false;
    canvas.className = 'topic-graph-canvas dragging';
    canvas.setPointerCapture?.(evt.pointerId);
  };

  canvas.onpointermove = (evt) => {
    const pt = toLocal(evt);
    if (draggingNode) {
      if (Math.hypot(pt.x - downX, pt.y - downY) >= 4) moved = true;
      const curW = Math.max(280, wrap.clientWidth || 680);
      const curH = Math.max(260, wrap.clientHeight || 340);
      draggingNode.x = Math.max(24, Math.min(curW - 24, pt.x));
      draggingNode.y = Math.max(24, Math.min(curH - 24, pt.y));
      drawTopicGraph(canvas);
      return;
    }

    const hit = findHit(pt.x, pt.y);
    const nextSlug = hit ? hit.slug : '';
    if (nextSlug !== state.graphHoverSlug) {
      state.graphHoverSlug = nextSlug;
      drawTopicGraph(canvas);
    }
    if (tipEl) {
      if (hit) {
        tipEl.className = 'graph-tooltip';
        tipEl.textContent = hit.isBroken
          ? `[[${hit.title}]]（断链 · 尚未建页）`
          : `[[${hit.title}]] · 入链 ${hit.inCount} / 出链 ${hit.outCount}`;
        const curW = wrap.clientWidth || 680;
        tipEl.style.left = `${Math.min(curW - 180, Math.max(8, pt.x + 12))}px`;
        tipEl.style.top = `${Math.max(8, pt.y - 26)}px`;
        canvas.style.cursor = 'pointer';
      } else {
        tipEl.className = 'graph-tooltip hidden';
        canvas.style.cursor = 'grab';
      }
    }
  };

  const endDrag = async (evt) => {
    if (!draggingNode) return;
    const node = draggingNode;
    draggingNode = null;
    canvas.className = 'topic-graph-canvas';
    canvas.releasePointerCapture?.(evt.pointerId);
    if (!moved) {
      if (node.isBroken) {
        showToast(`主题页「${node.title}」尚未创建`);
      } else {
        await openTopic(node.slug);
      }
    }
  };

  canvas.onpointerup = endDrag;
  canvas.onpointercancel = endDrag;
  canvas.onpointerleave = () => {
    if (!draggingNode && state.graphHoverSlug) {
      state.graphHoverSlug = '';
      if (tipEl) tipEl.className = 'graph-tooltip hidden';
      drawTopicGraph(canvas);
    }
  };
}

function renderSessionsTab(snap) {
  const prefs = snap?.preferences || [];
  const sessions = snap?.sessions || [];

  const prefHtml =
    prefs.length === 0
      ? '<div class="empty-box">暂无长期协作偏好条目。</div>'
      : `<div class="list">${prefs
          .map(
            (p) => `
            <div class="card">
              <p class="card-title">${escapeHtml(p.text)}</p>
              ${p.detail ? `<p class="card-detail">${escapeHtml(p.detail)}</p>` : ''}
              ${p.updatedAt ? `<div class="card-foot"><span>更新：${escapeHtml(p.updatedAt)}</span></div>` : ''}
            </div>
          `
          )
          .join('')}</div>`;

  const sessHtml =
    sessions.length === 0
      ? '<div class="empty-box">当前筛选条件下暂无会话索引记录。</div>'
      : `<div class="list">${sessions
          .map(
            (s) => `
            <div class="card">
              <div class="card-head">
                <div class="meta-row">
                  <span class="badge badge-accent">${escapeHtml(s.workspace)}</span>
                  <span class="badge">${s.turns} 轮</span>
                  <span class="badge">${escapeHtml(formatShortTime(s.updatedAt))}</span>
                </div>
                <div class="meta-row">
                  <button type="button" class="btn btn-sm" data-action="view-session-archive" data-id="${escapeHtml(s.conversationId)}">查看原话</button>
                  <button type="button" class="btn btn-sm" data-action="copy-id" data-id="${escapeHtml(s.conversationId)}">复制 ID</button>
                </div>
              </div>
              <p class="card-title">${escapeHtml(s.lastUserInput || '（无首轮摘要）')}</p>
              <div class="card-foot"><span class="mono">id: ${escapeHtml(s.conversationId)}</span></div>
            </div>
          `
          )
          .join('')}</div>`;

  return `
    <div class="section-title">长期协作偏好（${prefs.length}）</div>
    ${prefHtml}
    <div class="section-title" style="margin-top:16px;">最近跨区会话索引（${sessions.length}）</div>
    ${sessHtml}
  `;
}

function renderArchiveTab(snap) {
  const stats = state.l3Stats;
  const hasStats = Boolean(stats);
  const isStaleMcp = Boolean(state.l3Error && isMcpToolNotFoundError(state.l3Error));
  const journalStats = stats?.books?.journal || { files: 0, bytes: 0, earliestDate: '', latestDate: '' };
  const worksStats = stats?.books?.works || { files: 0, bytes: 0, earliestDate: '', latestDate: '' };
  const extraRoots = stats?.extraRoots || [];

  const dateRangeText = (b) => {
    if (!b.earliestDate && !b.latestDate) return '暂无分片';
    return b.earliestDate === b.latestDate ? b.latestDate : `${b.earliestDate} ~ ${b.latestDate}`;
  };

  const renderBookMetric = (label, bookStats) => {
    const valText = hasStats
      ? `${bookStats.files} 文件 · ${formatBytes(bookStats.bytes)}`
      : state.l3Error
        ? '未读取'
        : '读取中...';
    const subText = hasStats
      ? dateRangeText(bookStats)
      : state.l3Error
        ? isStaleMcp
          ? '本地档案未受影响，请重启客户端刷新 MCP'
          : '统计读取失败'
        : '—';
    return `
      <div class="metric-box">
        <div class="metric-lbl">${escapeHtml(label)}</div>
        <div class="metric-val tabular-nums" style="font-size:15px;margin-top:2px;">${escapeHtml(valText)}</div>
        <div class="brand-sub tabular-nums">${escapeHtml(subText)}</div>
      </div>
    `;
  };

  const summaryBadgeHtml = hasStats
    ? `<span class="badge tabular-nums">共 ${stats.totalFiles} 分片 · ${formatBytes(stats.totalBytes)}</span>`
    : state.l3Error
      ? `<span class="badge badge-warn">${isStaleMcp ? '后端 MCP 待重启' : '统计暂不可用'}</span>`
      : '<span class="badge">读取中...</span>';

  const primaryRootText = stats?.primaryRoot
    ? stats.primaryRoot
    : state.l3Error
      ? isStaleMcp
        ? '后端 MCP 未刷新（请重启 Antigravity 加载新版服务）'
        : '读取失败'
      : '加载中...';

  const extraHtml =
    extraRoots.length > 0
      ? `<div class="archive-extra-list">${extraRoots
          .map(
            (r) =>
              `<div class="meta-row"><span class="badge ${r.exists ? 'badge-ok' : 'badge-warn'}">${r.exists ? '外部盘已挂载' : '外部盘未挂载'}</span><span class="mono archive-path">${escapeHtml(r.path)}</span></div>`
          )
          .join('')}</div>`
      : '<div class="brand-sub" style="margin-top:6px;">提示：可在 ~/.agy-memory/config.json 配置 l3ExtraDirs，接入 1TB 随身 SSD 只读归档目录。</div>';

  const statusCard = `
    <div class="card" style="margin-bottom:10px;">
      <div class="card-head">
        <div class="meta-row">
          <strong>L3 原话级双册归档</strong>
          ${summaryBadgeHtml}
        </div>
        <div class="meta-row">
          <button type="button" class="btn btn-sm" data-action="l3-copy-path" ${stats?.primaryRoot ? '' : 'disabled'}>复制路径</button>
          <button type="button" class="btn btn-sm" data-action="l3-open-dir" data-target="primary"${isStaleMcp ? ' disabled title="后台 MCP 进程仍为旧版本，请重启 Antigravity 后使用"' : ''}>打开目录</button>
        </div>
      </div>
      <div class="archive-status-grid">
        ${renderBookMetric('日记本 (journal · 纯对话原话)', journalStats)}
        ${renderBookMetric('事记本 (works · 工具/思考流水)', worksStats)}
      </div>
      <div class="brand-sub" style="margin-top:6px;">主归档路径：<span class="mono archive-path">${escapeHtml(primaryRootText)}</span></div>
      ${extraHtml}
    </div>
  `;

  const workspaces = snap?.workspaces || [];
  const devices = stats?.devices || [];
  const wsOptions = ['<option value="">全部工作区</option>'].concat(
    workspaces.map(
      (w) => `<option value="${escapeHtml(w)}"${w === state.l3Workspace ? ' selected' : ''}>${escapeHtml(w)}</option>`
    )
  );
  const devOptions = ['<option value="">全部设备</option>'].concat(
    devices.map(
      (d) => `<option value="${escapeHtml(d)}"${d === state.l3DeviceId ? ' selected' : ''}>${escapeHtml(d)}</option>`
    )
  );

  const filterBar = `
    <div class="toolbar archive-filters">
      <div class="meta-row" style="width:100%;justify-content:space-between;">
        <div class="meta-row">
          <button type="button" class="btn btn-sm${state.l3Book === 'journal' ? ' btn-primary' : ''}" data-action="l3-book" data-book="journal">日记本 (journal)</button>
          <button type="button" class="btn btn-sm${state.l3Book === 'works' ? ' btn-primary' : ''}" data-action="l3-book" data-book="works">事记本 (works)</button>
          ${
            state.l3ConvId
              ? `<span class="badge badge-accent">会话：${escapeHtml(state.l3ConvId.slice(0, 8))} <button type="button" class="chip-clear-btn" data-action="l3-clear-conv" title="清除会话过滤">×</button></span>`
              : ''
          }
        </div>
        <div class="meta-row">
          <button type="button" class="btn btn-sm btn-primary" data-action="l3-search" ${state.l3Loading ? 'disabled' : ''}>${state.l3Loading ? '检索中...' : '查询'}</button>
          <button type="button" class="btn btn-sm" data-action="l3-reset" ${state.l3Loading ? 'disabled' : ''}>重置</button>
        </div>
      </div>
      <input id="l3-query-input" class="input search-input" type="search" value="${escapeHtml(state.l3Query)}" placeholder="在 ${state.l3Book === 'works' ? '事记本' : '日记本'} 中按关键词流式检索（回车查询）..." />
      <select id="l3-ws-select" class="select" aria-label="L3 工作区筛选">${wsOptions.join('')}</select>
      <select id="l3-device-select" class="select" aria-label="L3 设备筛选">${devOptions.join('')}</select>
      <input id="l3-date-from" class="input tabular-nums" type="date" value="${escapeHtml(state.l3DateFrom)}" aria-label="起始日期" title="起始日期" />
      <input id="l3-date-to" class="input tabular-nums" type="date" value="${escapeHtml(state.l3DateTo)}" aria-label="结束日期" title="结束日期" />
    </div>
  `;

  if (state.l3Loading && !state.l3Result) {
    return `${statusCard}${filterBar}<div class="empty-box">正在流式检索 L3 原话档案...</div>`;
  }
  if (state.l3Error) {
    if (isStaleMcp) {
      return `${statusCard}${filterBar}<div class="empty-box"><div>后台 MCP 进程仍为旧版本，尚未加载新版 L3 接口（本地记忆与 L3 原话文件均完好无损）。请完整退出并重启 Antigravity（或在插件管理中重载 agy-memory），即可恢复统计与跳转目录功能。</div><div class="brand-sub mono" style="margin-top:6px;">${escapeHtml(state.l3Error)}</div></div>`;
    }
    return `${statusCard}${filterBar}<div class="empty-box">${escapeHtml(state.l3Error)}</div>`;
  }

  const res = state.l3Result;
  const items = res?.items || [];
  const listHtml =
    items.length === 0
      ? '<div class="empty-box">当前筛选条件下暂无 L3 原话记录。</div>'
      : `<div class="list">${items
          .map((item) => {
            const expanded = state.l3ExpandedKeys.has(item.key);
            const hasMoreText = item.fullLength > item.preview.length;
            const displayText = expanded ? item.fullText : item.preview;
            const roleLabel =
              item.book === 'journal'
                ? item.role === 'user'
                  ? '用户'
                  : `助手${item.model ? `/${item.model}` : ''}`
                : item.type || 'STEP';
            const convShort = item.convId ? item.convId.slice(0, 8) : '—';
            const stepLabel = item.stepIndex !== null && item.stepIndex !== undefined ? `#${item.stepIndex}` : '';
            return `
              <div class="card">
                <div class="card-head">
                  <div class="meta-row">
                    <span class="badge tabular-nums">${escapeHtml(formatShortTime(item.ts))}</span>
                    <span class="badge badge-accent">${escapeHtml(item.workspace || 'global')}</span>
                    <span class="badge">${escapeHtml(item.deviceId)}</span>
                    <span class="badge ${item.role === 'user' ? 'badge-ok' : ''}">${escapeHtml(roleLabel)}</span>
                    <span class="badge mono">${escapeHtml(convShort)}${escapeHtml(stepLabel)}</span>
                  </div>
                  <div class="meta-row">
                    ${
                      item.convId
                        ? `<button type="button" class="btn btn-sm" data-action="copy-id" data-id="${escapeHtml(item.convId)}">复制 ID</button>`
                        : ''
                    }
                    ${
                      state.canSendMessage && item.convId
                        ? `<button type="button" class="btn btn-sm" data-action="l3-ask-ai" data-id="${escapeHtml(item.convId)}" data-ws="${escapeHtml(item.workspace || '')}">让 AI 深查</button>`
                        : ''
                    }
                  </div>
                </div>
                <div class="archive-body">${escapeHtml(displayText || '（无正文）')}</div>
                ${
                  hasMoreText
                    ? `<div class="card-foot"><span class="tabular-nums">共 ${item.fullLength} 字${item.truncated ? '（已安全截断）' : ''}</span><button type="button" class="btn btn-sm" data-action="l3-toggle-expand" data-key="${escapeHtml(item.key)}">${expanded ? '收起正文' : '展开全文'}</button></div>`
                    : ''
                }
              </div>
            `;
          })
          .join('')}</div>`;

  const pagerHtml = res
    ? `
      <div class="archive-pager">
        <button type="button" class="btn btn-sm" data-action="l3-page" data-dir="prev" ${state.l3Page <= 1 || state.l3Loading ? 'disabled' : ''}>上一页</button>
        <span class="brand-sub tabular-nums">第 ${res.page} 页 · ${res.countEstimated ? `已扫描至少 ${res.totalMatched} 条` : `共命中 ${res.totalMatched} 条`}${res.hasMore ? '（还有更多）' : ''}</span>
        <button type="button" class="btn btn-sm" data-action="l3-page" data-dir="next" ${!res.hasMore || state.l3Loading ? 'disabled' : ''}>下一页</button>
      </div>
    `
    : '';

  return `${statusCard}${filterBar}${listHtml}${pagerHtml}`;
}

function bindArchiveEvents() {
  const queryEl = document.getElementById('l3-query-input');
  if (queryEl) {
    queryEl.addEventListener('input', (e) => {
      state.l3Query = e.target.value;
    });
    queryEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        syncL3FilterInputs();
        state.l3Page = 1;
        state.l3ExpandedKeys.clear();
        loadL3Archive({ includeStats: false });
      }
    });
  }
  for (const [id, key] of [
    ['l3-ws-select', 'l3Workspace'],
    ['l3-device-select', 'l3DeviceId'],
    ['l3-date-from', 'l3DateFrom'],
    ['l3-date-to', 'l3DateTo'],
  ]) {
    document.getElementById(id)?.addEventListener('change', (e) => {
      state[key] = e.target.value;
    });
  }
}

const DREAM_KIND_LABELS = {
  sink_project_detail: '项目细节沉降',
  merge_memory: '重复记忆合并',
  trim_summary: '精简摘要',
  forget_memory: '软隐藏记忆',
  update_project: '更新项目地图',
  fix_topic: '修复跨区主题',
};

function renderDreamProposalDiff(p) {
  const b = p.before || {};
  const pl = p.payload || {};
  let beforeText = '';
  let afterText = '';

  if (p.kind === 'sink_project_detail') {
    beforeText = `[${b.workspace || pl.workspace}] 现状：${b.summary || ''}\n细节（${b.detailLength ?? (b.detail || '').length} 字）：\n${b.detail || '（空）'}`;
    const memLines = (pl.memories || []).map((m, i) => `${i + 1}. [${m.category || 'lesson'}] ${m.summary}`).join('\n');
    afterText = `[${pl.workspace}] 现状：${pl.summary || ''}\n精简细节（${(pl.detail || '').length} 字）：\n${pl.detail || '（空）'}\n\n沉入长期记忆（${(pl.memories || []).length} 条）：\n${memLines}`;
  } else if (p.kind === 'merge_memory') {
    const sup = b.supersedes || {};
    const fgs = (b.forgetTargets || []).map((t) => `- ${t.id}：${t.summary}`).join('\n');
    beforeText = `主干旧条 ${sup.id || ''}：${sup.summary || ''}${fgs ? `\n冗余待隐藏：\n${fgs}` : ''}`;
    afterText = `合并新条（supersedes ${pl.supersedesId || ''}）：\n${pl.keepSummary || ''}${pl.keepDetail ? `\n细节：${pl.keepDetail}` : ''}`;
  } else if (p.kind === 'trim_summary') {
    beforeText = `${b.id || pl.targetId}（${b.summaryLength ?? 0} 字）：\n${b.summary || ''}`;
    afterText = `精简后（${(pl.newSummary || '').length} 字）：\n${pl.newSummary || ''}${pl.newDetail ? `\n细节：${pl.newDetail}` : ''}`;
  } else if (p.kind === 'forget_memory') {
    beforeText = `${b.id || pl.targetId} [${b.workspace || ''}]：\n${b.summary || ''}`;
    afterText = `标为「别再提」（软隐藏可撤回）\n原因：${pl.reason || p.reason || ''}`;
  } else if (p.kind === 'update_project') {
    beforeText = `[${b.workspace || pl.workspace}] 现状：${b.summary || ''}\n细节：${b.detail || '（空）'}`;
    afterText = `[${pl.workspace}] 现状：${pl.summary || ''}\n细节：${pl.detail || '（空）'}`;
  } else if (p.kind === 'fix_topic') {
    beforeText = b.exists ? `[[${b.title || pl.name}]]（现有预览）：\n${b.bodyPreview || ''}` : `新建主题 [[${pl.name}]]`;
    afterText = `模式：${pl.mode || 'replace'}\n${String(pl.content || '').slice(0, 320)}`;
  }

  return `
    <div class="dream-diff-grid">
      <div class="dream-diff-box"><div class="dream-diff-label">改前（当前账本原文）</div>${escapeHtml(beforeText)}</div>
      <div class="dream-diff-box after"><div class="dream-diff-label">改后（批准后生效）</div>${escapeHtml(afterText)}</div>
    </div>
  `;
}

function renderMaintenanceAndDreamSection() {
  if (state.dreamApiMissing) {
    return `
      <div class="card" style="margin-bottom:10px;">
        <div class="card-head">
          <strong>清醒梦定期优化与机械保洁</strong>
          <span class="badge badge-warn">需重载窗口</span>
        </div>
        <div class="card-detail" style="margin-top:6px;">检测到新版清醒梦优化接口，重载当前 Antigravity 窗口后即可使用一键机械保洁、提案确认与快照回滚。</div>
      </div>
    `;
  }

  const ds = state.dreamStatus;
  const m = ds?.maintenance || {};
  const cfg = m.config || {};
  const sched = m.schedule || {};
  const lastSum = m.lastSummary;
  const pendingProposals = (ds?.proposals || []).filter((p) => p.status === 'pending');
  const latestSnap = ds?.latestRollbackableSnapshot || null;

  let schedBadge = '<span class="badge badge-ok">周期正常</span>';
  if (cfg.enabled === false) {
    schedBadge = '<span class="badge">定期已关闭</span>';
  } else if (sched.due) {
    schedBadge = '<span class="badge badge-warn">已到期待保洁</span>';
  }

  const lastLine = m.lastMaintenanceAt
    ? `上次保洁：${escapeHtml(formatShortTime(m.lastMaintenanceAt))}${
        lastSum
          ? `（清理 .bak ${lastSum.removedBakCount || 0} / .tmp ${lastSum.removedTmpCount || 0}、轮转日志 ${lastSum.rotatedLogCount || 0}、释放 ${escapeHtml(formatBytes(lastSum.reclaimedBytes || 0))}）`
          : ''
      }`
    : '尚未执行过机械保洁（随 auto-backup 每 ' + (cfg.intervalDays || 7) + ' 天自动联动，也可下方一键触发）。';

  let previewBar = '';
  if (state.dreamPreview?.summary) {
    const ps = state.dreamPreview.summary;
    previewBar = `
      <div class="dream-preview-bar">
        <strong>只读预演结果：</strong>可清理超期 .bak <strong>${ps.removedBakCount || 0}</strong> 个、残留 .tmp <strong>${ps.removedTmpCount || 0}</strong> 个、轮转日志 <strong>${ps.rotatedLogCount || 0}</strong> 个、隔离坏会话行 <strong>${ps.quarantinedSessionBadLines || 0}</strong> 条、修剪过期会话守卫 <strong>${ps.prunedConvGuards || 0}</strong> 条（预计释放 ${escapeHtml(formatBytes(ps.reclaimedBytes || 0))}，不触碰任何活跃记忆）。
      </div>
    `;
  }

  const promptCard = state.dreamPromptOpen
    ? `
      <div class="card" style="margin-bottom:10px;">
        <div class="card-head">
          <strong>整理工单指令（复制发给知遥起草提案）</strong>
          <button type="button" class="btn btn-primary" data-action="copy-dream-prompt">一键复制指令</button>
        </div>
        <textarea id="dream-prompt-textarea" class="dream-prompt-box" readonly>${escapeHtml(buildDreamCleanupPromptText())}</textarea>
      </div>
    `
    : '';

  const proposalsCard = pendingProposals.length > 0 || latestSnap
    ? `
      <div class="card" style="margin-bottom:10px;">
        <div class="card-head">
          <strong>清醒梦语义提案审阅${pendingProposals.length > 0 ? `（待确认 ${pendingProposals.length} 条）` : ''}</strong>
          <div class="meta-row">
            ${
              pendingProposals.length > 1
                ? `<button type="button" class="btn btn-primary" data-action="dream-apply-all" ${state.dreamBusy ? 'disabled' : ''}>全部批准落盘（自动建快照）</button>`
                : ''
            }
          </div>
        </div>
        ${
          pendingProposals.length > 0
            ? pendingProposals
                .map(
                  (p) => `
                <div class="card" style="margin-top:8px;">
                  <div class="card-head">
                    <div>
                      <span class="badge badge-accent">${escapeHtml(DREAM_KIND_LABELS[p.kind] || p.kind)}</span>
                      <strong style="margin-left:6px;">${escapeHtml(p.title || p.id)}</strong>
                    </div>
                    <div class="meta-row">
                      <button type="button" class="btn btn-primary" data-action="dream-apply-one" data-id="${escapeHtml(p.id)}" ${state.dreamBusy ? 'disabled' : ''}>批准落盘</button>
                      <button type="button" class="btn" data-action="dream-reject-one" data-id="${escapeHtml(p.id)}" ${state.dreamBusy ? 'disabled' : ''}>驳回</button>
                    </div>
                  </div>
                  <div class="card-detail" style="margin-top:4px;">理由：${escapeHtml(p.reason || '')} · <span class="mono">${escapeHtml(p.id)}</span></div>
                  ${renderDreamProposalDiff(p)}
                </div>
              `
                )
                .join('')
            : '<div class="card-detail" style="margin-top:6px;">当前没有待审提案。</div>'
        }
        ${
          latestSnap
            ? `
            <div class="dream-rollback-bar">
              <span>最近可回滚快照：<span class="mono">${escapeHtml(latestSnap.id)}</span>（${escapeHtml(formatShortTime(latestSnap.createdAt))} · ${latestSnap.proposalIds?.length || 0} 条提案）</span>
              <button type="button" class="btn" data-action="dream-rollback" data-id="${escapeHtml(latestSnap.id)}" ${state.dreamBusy ? 'disabled' : ''}>回滚上次清醒梦</button>
            </div>
          `
            : ''
        }
      </div>
    `
    : '';

  return `
    <div class="card" style="margin-bottom:10px;">
      <div class="card-head">
        <div class="meta-row">
          <strong>定期机械保洁（零 LLM · 每 ${cfg.intervalDays || 7} 天联动 auto-backup）</strong>
          ${schedBadge}
        </div>
        <div class="meta-row">
          <button type="button" class="btn" data-action="dream-maintain-preview" ${state.dreamBusy ? 'disabled' : ''}>预览可清理项</button>
          <button type="button" class="btn btn-primary" data-action="dream-maintain-run" ${state.dreamBusy ? 'disabled' : ''}>${state.dreamBusy ? '执行中...' : '立即机械保洁'}</button>
        </div>
      </div>
      <div class="card-detail" style="margin-top:6px;">${lastLine}</div>
      ${previewBar}
    </div>
    ${promptCard}
    ${proposalsCard}
  `;
}

function renderAuditTab() {
  const hasCleanupSuggestions = Boolean(
    state.auditReport?.details?.tips?.length ||
      (state.dreamStatus?.queue?.items || []).some((i) => !i.dismissed)
  );
  const cleanupBtnLabel = state.canSendMessage
    ? '让知遥起草整理提案'
    : state.dreamPromptOpen
      ? '收起整理指令'
      : '一键生成整理指令';

  const headerBar = `
    <div class="toolbar" style="justify-content:space-between;">
      <div class="meta-row">
        <strong>零 LLM 清醒梦体检</strong>
        <span class="brand-sub">${state.workspace ? `当前范围：${escapeHtml(state.workspace)}` : '当前范围：全工作区'}${state.lastAuditTime ? ` · 上次体检：${escapeHtml(state.lastAuditTime)}` : ''}</span>
      </div>
      <div class="meta-row">
        ${
          hasCleanupSuggestions
            ? `<button type="button" class="btn btn-primary" data-action="ask-ai-cleanup">${cleanupBtnLabel}</button>`
            : ''
        }
        <button type="button" class="btn" data-action="run-audit" ${state.auditLoading ? 'disabled' : ''}>${state.auditLoading ? '体检中...' : '立即体检'}</button>
      </div>
    </div>
  `;

  if (state.auditLoading && !state.auditReport) {
    return `${headerBar}<div class="empty-box">正在执行确定性体检...</div>`;
  }
  if (!state.auditReport) {
    return `${headerBar}<div class="empty-box">点击右上角「立即体检」扫描账本健康状态（严格只读，不修改任何文件）。</div>`;
  }

  const s = state.auditReport.summary || {};
  const d = state.auditReport.details || {};
  const maxChars = s.maxChars || 4500;
  const pct = Math.min(100, Math.round(((s.injectedChars || 0) / maxChars) * 100));
  const fillCls = s.hasTruncation || pct >= 95 ? 'danger' : pct >= 75 ? 'warn' : '';
  const compactMax = s.compactMaxChars || 2600;
  const compactPct = Math.min(100, Math.round(((s.compactChars || 0) / compactMax) * 100));
  const compactFillCls = s.compactHasTruncation || compactPct >= 95 ? 'danger' : compactPct >= 75 ? 'warn' : '';

  const issueCards = [];
  if ((d.sectionOverflows || []).length > 0) {
    issueCards.push(`
      <div class="card">
        <div class="card-title">子板块路标已触顶省略 (${d.sectionOverflows.length})</div>
        ${d.sectionOverflows
          .map((o) => `<div class="card-detail">• ${escapeHtml(o.detail)}</div>`)
          .join('')}
        <div class="card-detail" style="margin-top:4px;opacity:0.8;">可先归档旧条目，或在 ~/.agy-memory/config.json 中按需调整上限</div>
      </div>
    `);
  }
  if ((d.longProjectDetails || []).length > 0) {
    issueCards.push(`
      <div class="card">
        <div class="card-title">项目地图细节偏长 (${d.longProjectDetails.length})</div>
        ${d.longProjectDetails
          .map(
            (p) =>
              `<div class="card-detail">• [${escapeHtml(p.workspace)}] 细节 ${p.length} 字（建议 ≤ 350 字，把历史细节沉入记忆流）</div>`
          )
          .join('')}
      </div>
    `);
  }
  if ((d.longMemSummaries || []).length > 0) {
    issueCards.push(`
      <div class="card">
        <div class="card-title">偏长记忆摘要 (${d.longMemSummaries.length})</div>
        ${d.longMemSummaries
          .map(
            (m) =>
              `<div class="card-detail">• <span class="mono">${escapeHtml(m.id)}</span> [${escapeHtml(m.workspace)}]（${m.length} 字）：${escapeHtml(m.summary)}</div>`
          )
          .join('')}
      </div>
    `);
  }
  if ((d.staleProjects || []).length > 0) {
    issueCards.push(`
      <div class="card">
        <div class="card-title">陈旧项目地图 (${d.staleProjects.length})</div>
        ${d.staleProjects
          .map(
            (p) =>
              `<div class="card-detail">• [${escapeHtml(p.workspace)}] 最后更新：${escapeHtml(p.updatedAt)}（${p.ageDays === null ? '时间未知' : `已 ${p.ageDays} 天未更新`}）</div>`
          )
          .join('')}
      </div>
    `);
  }
  if ((d.duplicates || []).length > 0) {
    issueCards.push(`
      <div class="card">
        <div class="card-title">高相似重复记忆候选 (${d.duplicates.length})</div>
        ${d.duplicates
          .map(
            (pair) =>
              `<div class="card-detail">• 相似度 ${pair.similarity}%：<span class="mono">${escapeHtml(pair.a.id)}</span> [${escapeHtml(pair.a.workspace)}]「${escapeHtml(pair.a.summary)}」 ↔ <span class="mono">${escapeHtml(pair.b.id)}</span> [${escapeHtml(pair.b.workspace)}]「${escapeHtml(pair.b.summary)}」</div>`
          )
          .join('')}
      </div>
    `);
  }
  if ((d.danglingSupersedes || []).length + (d.forkConflicts || []).length + (d.longChains || []).length > 0) {
    issueCards.push(`
      <div class="card">
        <div class="card-title">supersedes 更正链告警</div>
        ${(d.danglingSupersedes || [])
          .map((x) => `<div class="card-detail">• ⚠️ 悬空引用：<span class="mono">${escapeHtml(x.id)}</span> → 不存在 <span class="mono">${escapeHtml(x.target)}</span></div>`)
          .join('')}
        ${(d.forkConflicts || [])
          .map((x) => {
            const heads = (x.branches || []).map((b) => `${b.headId}${b.hasSubFork ? '(含二次分叉)' : ''}`).join(', ');
            return `<div class="card-detail">• ⚠️ 分叉冲突（未裁决）：基线 <span class="mono">${escapeHtml(x.baselineId || x.oldId)}</span>（仅作参考）→ ${heads ? `分支头 ${escapeHtml(heads)}` : escapeHtml((x.newIds || []).join(', '))}</div>`;
          })
          .join('')}
        ${(d.longChains || [])
          .map((ch) => `<div class="card-detail">• 📏 过深链条（${ch.length} 层）：${escapeHtml(ch.join(' → '))}</div>`)
          .join('')}
      </div>
    `);
  }
  if (
    (d.brokenLinks || []).length +
      (d.orphanTopics || []).length +
      (d.aliasConflicts || []).length +
      (d.oversizedTopics || []).length +
      (d.parseErrorTopics || []).length +
      (d.missingSourceTopics || []).length >
    0
  ) {
    issueCards.push(`
      <div class="card">
        <div class="card-title">跨区主题与 [[双链]] 健康度</div>
        ${(d.brokenLinks || [])
          .map((b) => `<div class="card-detail">• 🔗 断链：[[${escapeHtml(b.fromTitle)}]] → [[${escapeHtml(b.targetRaw)}]]</div>`)
          .join('')}
        ${(d.orphanTopics || [])
          .map((o) => `<div class="card-detail">• 🏝️ 孤儿页：[[${escapeHtml(o.title)}]]</div>`)
          .join('')}
        ${(d.aliasConflicts || [])
          .map((a) => `<div class="card-detail">• ⚔️ 别名冲突：${escapeHtml(a.slug)}（${escapeHtml(a.topics.join(', '))}）</div>`)
          .join('')}
        ${(d.oversizedTopics || [])
          .map((v) => `<div class="card-detail">• 📦 超大页：[[${escapeHtml(v.title)}]]（${v.length} 字）</div>`)
          .join('')}
        ${(d.parseErrorTopics || [])
          .map((p) => `<div class="card-detail">• ⚠️ Frontmatter 解析异常：${escapeHtml(p.slug)}.md</div>`)
          .join('')}
        ${(d.missingSourceTopics || [])
          .map((m) => `<div class="card-detail">• 📝 缺来源标注：[[${escapeHtml(m.title)}]]</div>`)
          .join('')}
      </div>
    `);
  }

  const probesCard = (d.healthProbes || []).length > 0
    ? `
      <div class="card" style="margin-bottom:10px;">
        <div class="card-head">
          <strong>五维只读健康探针</strong>
          <span class="badge ${s.overallHealth === 'ERROR' ? 'badge-danger' : s.overallHealth === 'WARN' ? 'badge-warn' : 'badge-ok'}">总评：${escapeHtml(s.overallHealth || 'OK')} · 严格只读</span>
        </div>
        <div class="meta-row" style="flex-wrap:wrap;gap:6px;margin-top:8px;">
          ${d.healthProbes
            .map((p) => {
              const cls = p.status === 'ERROR'
                ? 'badge-danger'
                : p.status === 'WARN'
                  ? 'badge-warn'
                  : p.status === 'PENDING'
                    ? 'badge-accent'
                    : 'badge-ok';
              return `<span class="badge ${cls}" title="${escapeHtml(p.detail || '')}">[${escapeHtml(p.status)}] ${escapeHtml(p.label)}</span>`;
            })
            .join('')}
        </div>
      </div>
    `
    : '';

  return `
    ${headerBar}
    ${renderMaintenanceAndDreamSection()}
    ${probesCard}
    <div class="card" style="margin-bottom:10px;">
      <div class="card-head">
        <strong>SessionStart 开场注入预算${s.hasConfigOverride ? ' <span class="badge badge-accent">自定义预算</span>' : ''}</strong>
        <span class="badge ${fillCls === 'danger' ? 'badge-danger' : fillCls === 'warn' ? 'badge-warn' : 'badge-ok'}">${s.injectedChars || 0} / ${maxChars} 字符（${pct}%）${s.hasTruncation ? ' · 存在截断' : ''}</span>
      </div>
      <div class="progress-track"><div class="progress-fill ${fillCls}" style="width:${pct}%"></div></div>
      <div class="card-head" style="margin-top:8px;">
        <strong>/compact 压缩重注预算</strong>
        <span class="badge ${compactFillCls === 'danger' ? 'badge-danger' : compactFillCls === 'warn' ? 'badge-warn' : 'badge-ok'}">${s.compactChars || 0} / ${compactMax} 字符（${compactPct}%）${s.compactHasTruncation ? ' · 存在截断' : ''}</span>
      </div>
      <div class="progress-track"><div class="progress-fill ${compactFillCls}" style="width:${compactPct}%"></div></div>
    </div>
    <div class="audit-grid">
      <div class="metric-box"><div class="metric-val">${s.activeCount ?? 0}</div><div class="metric-lbl">活跃记忆</div></div>
      <div class="metric-box"><div class="metric-val">${(s.supersededCount ?? 0) + (s.forgottenCount ?? 0)}</div><div class="metric-lbl">已替代 / 已遗忘</div></div>
      <div class="metric-box"><div class="metric-val">${s.projectCount ?? 0}</div><div class="metric-lbl">项目地图</div></div>
      <div class="metric-box"><div class="metric-val">${s.topicCount ?? 0}</div><div class="metric-lbl">跨区主题页</div></div>
      <div class="metric-box"><div class="metric-val">${s.badLines ?? 0}</div><div class="metric-lbl">损坏行</div></div>
    </div>
    <div class="list">
      ${issueCards.length > 0 ? issueCards.join('') : '<div class="empty-box">账本整体清爽健康，未发现异常条目。</div>'}
      ${
        (d.tips || []).length > 0
          ? `<div class="card"><div class="card-title">1 分钟清醒梦整理建议</div>${d.tips.map((t) => `<div class="card-detail">• ${escapeHtml(t)}</div>`).join('')}</div>`
          : ''
      }
    </div>
  `;
}

function renderContent() {
  const contentEl = document.getElementById('content-area');
  if (!contentEl) return;
  if (state.error) {
    contentEl.innerHTML = `<div class="empty-box">${escapeHtml(state.error)}</div>`;
    return;
  }
  if (state.loading && !state.snapshot) {
    contentEl.innerHTML = '<div class="empty-box">正在读取哈基秘书记忆账本...</div>';
    return;
  }

  if (state.activeTab === 'memories') {
    contentEl.innerHTML = renderMemoriesTab(state.snapshot);
  } else if (state.activeTab === 'projects') {
    contentEl.innerHTML = renderProjectsTab(state.snapshot);
  } else if (state.activeTab === 'topics') {
    contentEl.innerHTML = renderTopicsTab(state.snapshot);
    if (state.topicViewMode === 'graph' && state.snapshot?.topics?.length) {
      initTopicGraph(state.snapshot.topics);
    }
  } else if (state.activeTab === 'sessions') {
    contentEl.innerHTML = renderSessionsTab(state.snapshot);
  } else if (state.activeTab === 'archive') {
    contentEl.innerHTML = renderArchiveTab(state.snapshot);
    bindArchiveEvents();
  } else if (state.activeTab === 'audit') {
    contentEl.innerHTML = renderAuditTab();
  }
}

function renderView() {
  renderTabsAndToolbar();
  renderContent();
  renderToast();
}

async function bootstrap() {
  mountShell();
  renderView();

  // 按 MCP Apps 规范：先绑定事件处理器，再 connect()
  app.ontoolinput = ({ arguments: args }) => {
    if (!args || typeof args !== 'object') return;
    if (args.tab && TABS.some((t) => t.id === args.tab)) {
      state.activeTab = args.tab;
    }
    if (typeof args.workspace === 'string') state.workspace = args.workspace.trim();
    if (typeof args.query === 'string') state.query = args.query.trim();
    renderTabsAndToolbar();
  };

  app.ontoolresult = (result) => {
    const payload = extractPayload(result);
    if (!payload) return;
    if (state.fallbackTimer) {
      clearTimeout(state.fallbackTimer);
      state.fallbackTimer = null;
    }
    let changed = false;
    if (payload.initialTab && TABS.some((t) => t.id === payload.initialTab)) {
      state.activeTab = payload.initialTab;
    }
    if (typeof payload.initialWorkspace === 'string' && payload.initialWorkspace !== state.workspace) {
      state.workspace = payload.initialWorkspace;
      changed = true;
    }
    if (typeof payload.initialQuery === 'string' && payload.initialQuery !== state.query) {
      state.query = payload.initialQuery;
      changed = true;
    }
    if (payload.initialSnapshot) {
      state.hydratedFromToolResult = true;
      state.loadSeq += 1;
      applySnapshot(payload.initialSnapshot);
      renderView();
      if (state.activeTab === 'audit' && !state.auditReport) {
        runAudit();
      }
      if (state.activeTab === 'archive' && !state.l3Result) {
        loadL3Archive({ includeStats: true });
      }
      return;
    }
    renderTabsAndToolbar();
    if (changed || !state.snapshot) {
      loadSnapshot();
    } else if (state.activeTab === 'audit' && !state.auditReport) {
      runAudit();
    } else if (state.activeTab === 'archive' && !state.l3Result) {
      loadL3Archive({ includeStats: true });
    } else {
      renderContent();
    }
  };

  app.ontoolcancelled = ({ reason }) => {
    state.loading = false;
    state.auditLoading = false;
    showToast(reason ? `操作已取消：${reason}` : '操作已取消');
    renderView();
  };

  app.onhostcontextchanged = (ctx) => {
    applyHostCtx(ctx);
  };

  try {
    await app.connect();
    applyHostCtx(app.getHostContext());
    const caps = app.getHostCapabilities();
    state.canSendMessage = Boolean(caps?.message);
    if (!state.hydratedFromToolResult && !state.snapshot) {
      state.fallbackTimer = setTimeout(() => {
        state.fallbackTimer = null;
        if (!state.hydratedFromToolResult && !state.snapshot) {
          loadSnapshot();
        }
      }, 40);
    } else if (state.activeTab === 'audit' && !state.auditReport) {
      await runAudit();
    } else if (state.activeTab === 'archive' && !state.l3Result) {
      await loadL3Archive({ includeStats: true });
    }
  } catch (err) {
    state.loading = false;
    state.error = err?.message || '连接 Antigravity 宿主失败，请刷新面板重试';
    renderView();
  }
}

bootstrap();
