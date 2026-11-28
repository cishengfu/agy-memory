# 随身哈基米 · AGY Memory

一个零依赖、KV-Cache 友好的 **Google Antigravity** 跨工作区轻量长期记忆插件。  
让 AI 在不同工作区、不同会话之间持续记住你们共同沉淀的项目背景、踩坑经验、关键拍板与协作偏好，同时严格分区防串台。

## 核心特性

1. **纯文本账本与跨区主题库（默认位于 `~/.agy-memory/`，与插件代码物理隔离，V2 全程向后兼容且带多进程并发目录锁）**
   - `preferences.md`：长期稳定的沟通与协作偏好；
   - `projects.md`：跨工作区项目地图（每个工作区保留简洁一节，原地更新不膨胀）；
   - `memories.jsonl`：跨区沉淀下来的决定、经验与踩坑（支持 `supersedes` 更正旧认识，支持软遗忘 `forgotten` 与恢复）；
   - `topics/*.md`：跨工作区常青主题页（支持 `aliases`/`workspaces`/`pin` 元信息与 `[[双链]]` 互连）；
   - `sessions.jsonl`：由 `Stop` Hook 自动维护的最近 100 次跨区会话索引（原话证据按需直接读取 Antigravity 原生 `transcript.jsonl`，不重复抄日记）。
2. **`SessionStart` 极薄路标注入（严控 ≤ 3200 字符）**：新会话启动时只注入一次，项目地图自适应单行路标（当前工作区置顶、超预算时动态收缩摘要并提示余量），跨区主题页仅注无结论路标（最多 6 条），避免截断并保护 KV-Cache 前缀缓存；每条跨区内容强标 `[本区]` / `[其他工作区]` / `来源` 防串台红线。
3. **`PreInvocation` 上下文压缩自动防失忆重注**：平时零注入，已实现 `/compact` 指令、步数回落与尾部压缩标记三路检测与防重复护栏（待真机 `/compact` 样本进一步校准，支持设置 `AGY_MEMORY_DEBUG=1` 记录 `~/.agy-memory/debug.log` 观测日志）。
4. **`Stop` 毫秒级会话索引**：每轮结束同步更新元数据索引，零上下文占用。
5. **极简本地 Stdio MCP 工具 + 原生 MCP App 可视化面板**：
   - `memory_remember`：写入 `memory` / `project` / `preference`（支持 `supersedes`）；
   - `memory_recall`：按关键词（支持中文无空格 2-gram 重叠）、工作区或 `conversationId` 检索记忆，支持跨区主题页检索与 **1 跳 `[[双链]]` 自动展开**，并可拉取历史会话原话证据；
   - `memory_forget`：标记「别再提」或恢复遗忘（多命中时返回候选列表防止误删）；
   - `memory_topic`：管理跨区主题页（`read` / `write` / `list`，`replace` 前自动留单份 `.bak`）；
   - `memory_audit`：零 LLM 确定性「清醒梦」体检（严格只读），检查预算截断风险、陈旧项目、高相似重复候选、`supersedes` 链及主题断链/孤儿页/别名冲突；
   - `memory_dashboard`：内置原生 **MCP App** 可视化记忆面板（支持右侧辅助窗 `aux_pane` 与左侧栏全屏 `global` 入口，零常驻后台进程/零端口占用，跟随宿主明暗主题切换；支撑面板交互的 `memory_ui_*` 工具均声明 `visibility: ["app"]`，对模型上下文零占用）。
6. **首次会话主动引导（仅一次）**：全新安装后的第一个会话中，会自动向助手注入一次简短引导，主动告知你 `~/.agy-memory/` 独立账本位置以及跨设备同步/备份建议（若你有更顺手的方案，直接对话即可按你的习惯定制）。

## 环境要求

- Node.js >= 20（**运行时零第三方依赖**，纯 Node.js ESM；前端面板已预打包为单文件自包含 `ui/dashboard.html`，仅二次修改前端源码重新构建时才需 `npm install && npm run build:ui`）
- Google Antigravity（Desktop / CLI / IDE）

## 快速安装

```bash
git clone https://github.com/cishengfu/agy-memory.git
cd agy-memory

# 运行全量单元测试（纯临时目录隔离，不碰真实账本）
node --test test/all.test.mjs

# 安装到 ~/.gemini/config/plugins/agy-memory 并幂等初始化 ~/.agy-memory/
node scripts/install.mjs
```

安装完成后可在 Antigravity 的 **Customizations / Plugins** 中看到 **`随身哈基米 · AGY Memory`**，新开会话即自动生效（若本地 MCP 未即时拉起，重启一次 Antigravity 即可）。

## 隐私隔离与独立备份

- 插件源码仓与个人记忆数据严格分离：所有个人记忆都保存在 `~/.agy-memory/`，升级或重装插件**绝不会覆盖**任何已有记忆文件。
- **跨设备同步建议（默认参考，可按需自改）**：推荐将 `~/.agy-memory/` 初始化为一个私有 Git 仓库进行多机同步（可保留完整 diff 历史，避免普通网盘同步产生冲突副本）；大容量云盘（如 Google Drive）适合用于定时打包冷备份。如果有更适合自己的备份习惯，装好后直接跟你的助手说即可调整。

## 卸载方式

1. 删除全局插件目录 `~/.gemini/config/plugins/agy-memory/`（或直接在 Antigravity Customizations 界面禁用/卸载）。
2. 如需彻底清除记忆数据，手动备份或删除 `~/.agy-memory/`。

## V2 演进路线

- [x] **V2.0 防失忆与质量包**：开场单行路标投影、零 LLM 清醒梦体检工具 `memory_audit`、`PreInvocation` 压缩重注框架（已实现三路检测，待真机 `/compact` 样本校准，支持 `AGY_MEMORY_DEBUG=1`）；
- [x] **V2.1 跨区多跳联想与加固包**：`topics/*.md` + `[[双链]]` 跨区主题页（`memory_topic`）、`memory_recall` 1 跳展开与中文无空格 2-gram 召回、多进程目录锁与防挂死 Hook IO、断链/孤儿/别名冲突体检；
- [x] **V2.2a 可视化记忆面板（MCP App）**：`ui/dashboard.html` 原生单文件面板（`aux_pane` + `global` 双入口，支持分工作区/关键词筛选、主题 `[[双链]]` 跳转、一键遗忘/恢复与清醒梦体检视图）；
- [ ] **V2.2b 多端分片同步包**：多设备分片写入、追加式墓碑遗忘与外部定时冷备份脚本支持。
