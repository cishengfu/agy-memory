/**
 * 零依赖轻量 MCP Apps JSON-RPC 2.0 桥接客户端（基于 window.parent.postMessage）。
 * 等价替代 @modelcontextprotocol/ext-apps，彻底剥离 zod 与 @modelcontextprotocol/client 体积负担。
 */

const PROTOCOL_VERSION = '2026-01-26';
const DEFAULT_REQUEST_TIMEOUT_MS = 60000;

/**
 * 同步宿主明暗主题到文档根节点。
 * @param {string} theme
 */
export function applyDocumentTheme(theme) {
  if (theme !== 'light' && theme !== 'dark') return;
  const root = document.documentElement;
  root.setAttribute('data-theme', theme);
  root.style.colorScheme = theme;
}

/**
 * 同步宿主注入的 CSS 变量（仅写入以 -- 开头的合法自定义属性）。
 * @param {Record<string, string | undefined>} variables
 * @param {HTMLElement} [target]
 */
export function applyHostStyleVariables(variables, target = document.documentElement) {
  if (!variables || typeof variables !== 'object' || !target?.style) return;
  for (const [key, value] of Object.entries(variables)) {
    if (typeof key === 'string' && key.startsWith('--') && typeof value === 'string') {
      target.style.setProperty(key, value);
    }
  }
}

export class App {
  constructor(appInfo, appCapabilities = {}, options = { autoResize: true }) {
    this._appInfo = appInfo || { name: 'mcp-app', version: '1.0.0' };
    this._appCapabilities = appCapabilities || {};
    this._options = { autoResize: true, ...(options || {}) };
    this._target = typeof window !== 'undefined' ? window.parent : null;
    this._nextId = 1;
    this._pending = new Map();
    this._hostCapabilities = undefined;
    this._hostInfo = undefined;
    this._hostContext = undefined;
    this._connected = false;
    this._cleanupResize = null;

    this.ontoolinput = undefined;
    this.ontoolinputpartial = undefined;
    this.ontoolresult = undefined;
    this.ontoolcancelled = undefined;
    this.onhostcontextchanged = undefined;

    this._onMessage = (event) => {
      if (this._target && event.source && event.source !== this._target) return;
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') return;

      // 1. 响应本端发出的 JSON-RPC 请求
      if (Object.prototype.hasOwnProperty.call(msg, 'id') && !Object.prototype.hasOwnProperty.call(msg, 'method')) {
        const entry = this._pending.get(msg.id);
        if (!entry) return;
        this._pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.error) {
          const errMsg = typeof msg.error?.message === 'string' ? msg.error.message : 'MCP 请求失败';
          const err = new Error(errMsg);
          if (msg.error?.code !== undefined) err.code = msg.error.code;
          if (msg.error?.data !== undefined) err.data = msg.error.data;
          entry.reject(err);
        } else {
          entry.resolve(msg.result);
        }
        return;
      }

      // 2. 宿主主动发来的 JSON-RPC 请求
      if (Object.prototype.hasOwnProperty.call(msg, 'id') && typeof msg.method === 'string') {
        if (msg.method === 'ping' || msg.method === 'ui/resource-teardown') {
          this._post({ jsonrpc: '2.0', id: msg.id, result: {} });
        } else {
          this._post({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          });
        }
        return;
      }

      // 3. 宿主发来的 JSON-RPC 通知
      if (typeof msg.method === 'string') {
        const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
        switch (msg.method) {
          case 'ui/notifications/tool-input':
            this.ontoolinput?.(params);
            break;
          case 'ui/notifications/tool-input-partial':
            this.ontoolinputpartial?.(params);
            break;
          case 'ui/notifications/tool-result':
            this.ontoolresult?.(params);
            break;
          case 'ui/notifications/tool-cancelled':
            this.ontoolcancelled?.(params);
            break;
          case 'ui/notifications/host-context-changed':
            this._hostContext = { ...(this._hostContext || {}), ...params };
            this.onhostcontextchanged?.(params);
            break;
          default:
            break;
        }
      }
    };
  }

  _post(message) {
    if (!this._target || typeof this._target.postMessage !== 'function') {
      throw new Error('当前环境缺少宿主窗口通信通道');
    }
    this._target.postMessage(message, '*');
  }

  _request(method, params, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(new Error(`宿主请求超时 (${method})`));
      }, timeoutMs);
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._post({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  _notify(method, params) {
    this._post({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  _setupSizeChangedNotifications() {
    if (typeof ResizeObserver === 'undefined' || typeof document === 'undefined') return null;
    let scheduled = false;
    let lastWidth = 0;
    let lastHeight = 0;

    const measureAndSend = () => {
      if (scheduled) return;
      scheduled = true;
      requestAnimationFrame(() => {
        scheduled = false;
        const root = document.documentElement;
        const prevHeight = root.style.height;
        root.style.height = 'max-content';
        const height = Math.ceil(root.getBoundingClientRect().height);
        root.style.height = prevHeight;
        const width = Math.ceil(window.innerWidth);
        if (width !== lastWidth || height !== lastHeight) {
          lastWidth = width;
          lastHeight = height;
          try {
            this._notify('ui/notifications/size-changed', { width, height });
          } catch {
            // 忽略尺寸上报异常
          }
        }
      });
    };

    measureAndSend();
    const observer = new ResizeObserver(measureAndSend);
    observer.observe(document.documentElement);
    if (document.body) observer.observe(document.body);
    return () => observer.disconnect();
  }

  async connect(target = typeof window !== 'undefined' ? window.parent : null) {
    if (this._connected) throw new Error('App is already connected');
    this._target = target;
    window.addEventListener('message', this._onMessage);
    this._connected = true;

    try {
      const initResult = await this._request(
        'ui/initialize',
        {
          appCapabilities: this._appCapabilities,
          appInfo: this._appInfo,
          protocolVersion: PROTOCOL_VERSION,
        },
        30000
      );
      if (!initResult || typeof initResult !== 'object') {
        throw new Error('宿主返回了无效的 ui/initialize 结果');
      }
      this._hostCapabilities = initResult.hostCapabilities;
      this._hostInfo = initResult.hostInfo;
      this._hostContext = initResult.hostContext;
      this._notify('ui/notifications/initialized', {});
      if (this._options.autoResize) {
        this._cleanupResize = this._setupSizeChangedNotifications();
      }
    } catch (err) {
      this.close();
      throw err;
    }
  }

  close() {
    if (typeof window !== 'undefined') {
      window.removeEventListener('message', this._onMessage);
    }
    if (this._cleanupResize) {
      this._cleanupResize();
      this._cleanupResize = null;
    }
    for (const entry of this._pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('MCP App 连接已关闭'));
    }
    this._pending.clear();
    this._connected = false;
  }

  getHostCapabilities() {
    return this._hostCapabilities;
  }

  getHostVersion() {
    return this._hostInfo;
  }

  getHostContext() {
    return this._hostContext;
  }

  async callServerTool(params) {
    if (!params || typeof params !== 'object') {
      throw new Error('callServerTool 参数必须是对象');
    }
    return this._request('tools/call', params);
  }

  async sendMessage(params) {
    return this._request('ui/message', params);
  }
}
