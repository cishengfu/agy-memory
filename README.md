<div align="center">
  <img src="./assets/logo.png" width="140" alt="哈基秘书 · AGY Memory" />
  <h1>哈基秘书 · AGY Memory</h1>
  <p>一个零依赖、KV-Cache 友好的 <strong>Google Antigravity</strong> 跨工作区轻量长期记忆插件</p>
  <p>
    <img src="https://img.shields.io/badge/version-v0.10.0-blue?style=flat-square" alt="version" />
    <img src="https://img.shields.io/badge/license-MIT-green?style=flat-square" alt="license" />
    <img src="https://img.shields.io/badge/node-%3E%3D20-339933?style=flat-square" alt="node" />
    <img src="https://img.shields.io/badge/deps-zero%20runtime-purple?style=flat-square" alt="zero-deps" />
  </p>
</div>

让 AI 在不同工作区、不同会话之间持续记住你们共同沉淀的项目背景、踩坑经验、关键拍板与协作偏好，同时严格分区防串台。

> 📖 延伸阅读：[详细原理、装与没装对照与大白话指南（docs/GUIDE.md）](./docs/GUIDE.md)

## 核心特性

1. **纯文本账本与跨区主题库（默认位于 `~/.agy-memory/`，与插件代码物理隔离，按设备分片 + 并发目录锁，100% 向后兼容老数据）**
   - `preferences.md`：长期稳定的沟通与协作偏好；
   - `projects.md`：跨工作区项目地图（每个工作区保留简洁一节，原地更新不膨胀）；
   - `memories/<deviceId>.jsonl`（并自动合并读取老版 `memories.jsonl`）：按本机设备分片追加记录跨区决定、经验与踩坑，遗忘/恢复同样写入追加式墓碑事件，Git 同步会检查本地分片记录，并在隔离副本中处理变基；
   - `topics/*.md`：跨工作区常青主题页（支持 `aliases`/`workspaces`/`pin` 元信息与 `[[双链]]` 互连）；
   - `sessions.jsonl` & `session-privacy.json` & `device.json` & `state.json` & `config.json`：均列入 `.gitignore`，仅本机保留，不参与多端同步与冷备（`session-privacy.json` 记录单会话无痕开关，30 天自动过期；`config.json` 为可选本地预算覆盖，如 `sessionMaxChars` / `compactMaxChars`，带安全封顶）。
2. **`SessionStart` 极薄路标注入（默认 ≤ 4500 字符）**：新会话启动时只注入一次，采用 8 位短 ID 摘要、非当前工作区按单区 ≤ 2 条严格限流防刷屏；项目地图自适应单行路标（当前工作区置顶、超预算时动态收缩摘要并提示余量），跨区主题页仅注无结论路标（最多 8 条），避免截断并保护 KV-Cache 前缀缓存；每条跨区内容强标 `[本区]` / `[其他工作区]` / `来源` 防串台红线。内置零 Token 清醒梦提醒哨兵（平时 0 字符静默，仅在开场或 `/compact` 预算 ≥ 85%、子板块路标出现省略或超 14 天未体检时轻提示）。
3. **`PreInvocation` 上下文压缩自动防失忆重注**：平时零注入，已实现 `/compact` 指令、步数回落与尾部压缩标记三路检测与防重复护栏（待真机 `/compact` 样本进一步校准，支持设置 `AGY_MEMORY_DEBUG=1` 记录 `~/.agy-memory/debug.log` 观测日志）。
4. **`Stop` 毫秒级会话索引**：每轮结束同步更新元数据索引，零上下文占用。
5. **分级懒加载本地 Stdio MCP 工具 + 原生 MCP App 可视化面板**（仅 `memory_remember` / `memory_recall` 保持 Eager，其余 6 个低频工具设为 Lazy 按需加载大幅降低常驻 Token）：
   - `memory_remember`：写入 `memory` / `project` / `preference`（支持 `supersedes`、`sourceConversationId` 原话溯源外键与标签自动小写归一化）；
   - `memory_recall`：按关键词（支持中文无空格 2-gram 重叠与轻量 **IDF 权重排序**）、工作区或 `conversationId` 检索记忆，支持跨区主题页检索与 **1 跳 `[[双链]]` 自动展开**，并可拉取历史会话原话证据及会话级关联记忆提示（已遗忘项默认脱敏占位）；
   - `memory_forget`：标记「别再提」或恢复遗忘（多命中时返回候选列表防止误删；支持 `cascadeSuperseded` / `excludeIds` 防“剥洋葱”式旧记录回魂）；
   - `memory_topic`：管理跨区主题页（`read` / `write` / `list`，`replace` 前自动留 `.bak`，引导附来源标注、原话摘录与认知演变史）；
   - `memory_audit`：零 LLM 确定性「清醒梦」体检（默认严格只读零写盘，显式 `recordAudit: true` 时同步刷新体检时间与待办队列），检查预算截断风险、陈旧项目、高相似重复候选、`supersedes` 链与分叉头节点冲突、标签分裂及主题断链/孤儿页/别名冲突；
   - `memory_dream`：双层「清醒梦」优化与定期保洁引擎（支持零 LLM 机械保洁含 L3 `works/` 超 7 天无损 `.gz` 压缩、语义提案草稿、强制快照落盘与一键回滚）；
   - `memory_privacy`（Lazy）：管理单会话级无痕开关（`status` / `set` / `clear` / `list`，支持细粒度 `skipInject` / `skipArchive` / `incognito` 与凭据拦截备注，配合环境变量 `AGY_MEMORY_INCOGNITO=1` 实现全局无痕覆盖）；
   - `memory_dashboard`：内置原生 **MCP App** 可视化记忆面板（零依赖轻量 `postMessage` 桥接，支持 `aux_pane` 与 `global` 入口，内置 **2D Canvas `[[双链]]` 星图**、**录屏隐私遮罩**、**单会话无痕切换**、**Markdown 预览导入**与一键清醒梦体检；`memory_ui_*` 工具均声明 `visibility: ["app"]`，对模型上下文零占用）。
6. **首次会话轻量导览与按需家族教程（`haji-family-guide`）**：全新安装后的首次会话只附 3–4 行极简轻提示；日常零常驻占用，随时说出「哈基教程」或「什么时候用哪个插件」即可按本机实际已装成员按需展开速查导览。
7. **L3 原话级双册归档与「原话档案」Tab（`v0.7.x`）**：`Stop` 钩子自动分离沉淀纯对话原话（`journal/`）与工具执行过程（`works/`），面板新增「原话档案」视图（含敏感字段脱敏与外置存储扩展位），支持按 `conversationId` 或日期区间流式溯源。
8. **`v0.8.0` 三轻量安全与召回升级**：内置 Cookie / `Set-Cookie` 与常见高置信凭据同源脱敏、召回三道降噪闸门 + `0.35` 尾噪截断、以及防复活墓碑事件 + 5 维健康探针 + Windows 原子写重试。
9. **`v0.9.0` 跨机双向 L3 云同步与借机零外流隔离**：
   - **双向 L3 云端互通（先 Pull 后 Push）**：`syncL3ToRclone` 与 `scripts/auto-backup.mjs` 自动按 `deviceId` 拉取他机新增/增长分片（默认仅拉取 `journal/`，可在 `config.json` 配置 `l3PullBooks` 或 CLI 传 `--l3-pull-books` / `--no-l3-pull`），经字节数、MD5、合法 JSONL 与前缀一致校验后短持锁原子落盘，空仓新副机亦可首跑直拉主力机原话；
   - **脱敏单次严格幂等 & `Stop` 钩子安全回退**：根治命令行 `--flag` 与 JSON 嵌套字符串二轮脱敏破坏引号/反引号问题，同时修复宿主传入非默认 `transcriptPath` 时 L3 归档静默跳过问题；
   - **借机态 Fail-Closed 隔离**：自动识别 `.guest-mode.json` / `.agy-pocket-guest.lock` 拦截所有云端与本地外发备份，排除 `.guest-l3-cache/` 防止回流膨胀，并隔离借机前宿主已有旧会话。
10. **`v0.10.0` 原话溯源外键、防“剥洋葱”级联遗忘、单会话无痕与分叉头节点追踪**：
    - **原话溯源关联（`sourceConversationId`）**：`memory_remember` 支持绑定来源会话 UUID，`memory_recall({ conversationId })` 拉取原话时自动附带克制的会话级关联记忆列表，已遗忘条目默认脱敏占位（`已遗忘记录`）；
    - **更正链防“剥洋葱”（`cascadeSuperseded` / `excludeIds`）**：遗忘链头记忆时自动探测受波及的旧版本，支持可选级联隐藏整条更正链并用 `excludeIds` 豁免需保留节点，同时联动 `memory_dream` 提案；
    - **单会话级无痕开关（`memory_privacy` / `AGY_MEMORY_INCOGNITO`）**：配置落盘于本机 `~/.agy-memory/session-privacy.json`（30 天自动过期，已入 `.gitignore`、冷备与 `agy-pocket` 强排隔离），支持 `SessionStart` / `PreInvocation` 零注入与 `Stop` 零索引/零 L3 归档，面板提供零常驻噪音的轻开关；
    - **多端分叉头节点追踪**：`memory_audit` 与 `scripts/sync.mjs` 合并后自动识别多设备并发更正同一基线产生的分叉，沿各自更正链追踪到最新分支头节点并给出轻量告警。

## 环境要求

- Node.js >= 20（**运行时零第三方依赖**，纯 Node.js ESM；前端面板已预打包为单文件自包含 `ui/dashboard.html`，仅二次修改前端源码重新构建时才需 `npm install && npm run build:ui`）
- Google Antigravity（Desktop / CLI / IDE）

## 快速安装

### 方式一：AGY Market 一键安装（推荐）
在 **AGY Market** 侧边栏搜索 `agy-memory`（哈基秘书）一键安装，或运行：
```bash
npx --yes github:azwosile/agy-market add https://github.com/cishengfu/agy-memory
```

### 方式二：一句话发给 Antigravity AI 自安装
> 🤖 **懒人一键安装**：直接把下面这句话发给 Antigravity，让 Agent 按 [`INSTALL_AGENT.md`](./INSTALL_AGENT.md) 替你克隆、跑完测试并安装：
> ```text
> 请阅读 https://github.com/cishengfu/agy-memory 的 INSTALL_AGENT.md，帮我克隆到本地跑完测试并完成安装（绝不覆盖已有 ~/.agy-memory 数据）。
> ```

### 方式三：Windows 双击 `install.bat`（免装 Node.js）或命令行
- **Windows 双击安装包**：下载或克隆仓库后，直接双击根目录 **`install.bat`**（自动复用 Antigravity 内置 `agy-node`，无需单独安装 Node.js）。
- **命令行安装**：
```bash
git clone https://github.com/cishengfu/agy-memory.git
cd agy-memory

# 运行全量单元测试（纯临时目录隔离，不碰真实账本）
node --test test/all.test.mjs

# 安装到 ~/.gemini/config/plugins/agy-memory 并幂等初始化 ~/.agy-memory/
node scripts/install.mjs
```

安装完成后可在 Antigravity 的 **Customizations / Plugins** 中看到 **`哈基秘书 · AGY Memory`**，新开会话即自动生效（若本地 MCP 未即时拉起，重启一次 Antigravity 即可）。

## 隐私隔离、多设备同步与冷备份

- 插件源码仓与个人记忆数据严格分离：所有个人记忆都保存在 `~/.agy-memory/`，升级或重装插件**绝不会覆盖**任何已有记忆文件。
- **多设备私有 Git 仓同步（`scripts/sync.mjs`）**：各设备只向自己的 `memories/<deviceId>.jsonl` 追加记忆与遗忘墓碑事件，本机专属的 `device.json` / `sessions.jsonl` / `state.json` 自动由 `.gitignore` 隔离：
  ```bash
  # 1. 初始化并绑定私有 Git 仓库。认证使用 SSH 或 Git 凭据管理器
  node scripts/sync.mjs init <你的私有仓库URL>

  # 2. 日常双向同步（本地提交 -> 拉取 -> 在临时工作区变基 -> 核对分片并推送；冲突时保留活动账本）
  node scripts/sync.mjs sync

  # 3. 查看当前设备 ID、分片数与仓库状态
  node scripts/sync.mjs status
  ```
- **定时冷备份与云盘配额自适应同步（`scripts/backup.mjs` & `scripts/auto-backup.mjs`）**：适合定期把 `~/.agy-memory/` 打包落到移动硬盘或通过 `rclone` 无感自动上传云盘（支持 `--slim` 极简核心包及按云端总配额/剩余空间自动从完整包降级为缩减包）：
  ```bash
  # 按本机收据在同类归档中保留最近 14 份。完整包跳过 Git 元数据和诊断日志，--slim 另跳过会话和状态
  node scripts/backup.mjs backup --dest "<你的云盘或硬盘备份目录>" --keep 14

  # 查看已有备份 / 从归档演练还原到空目录
  node scripts/backup.mjs list --dest "<你的云盘或硬盘备份目录>"
  node scripts/backup.mjs restore "<备份文件.tar.gz>" --target "<空目录路径>"

  # 打印 Windows 计划任务 / macOS & Linux cron 定时命令（按需传入 --rclone-remote 联动云端）
  node scripts/backup.mjs schedule-hint --dest "<你的云盘或硬盘备份目录>" --time 22:00 --rclone-remote "gdrive:AGY-Memory-Backups"
  ```

## 卸载方式

1. 删除全局插件目录 `~/.gemini/config/plugins/agy-memory/`（或直接在 Antigravity Customizations 界面禁用/卸载）。
2. 如需彻底清除记忆数据，手动备份或删除 `~/.agy-memory/`。

## V2 演进路线

- [x] **V2.0 防失忆与质量包**：开场单行路标投影、零 LLM 清醒梦体检工具 `memory_audit`、`PreInvocation` 压缩重注框架（已实现三路检测，待真机 `/compact` 样本校准，支持 `AGY_MEMORY_DEBUG=1`）；
- [x] **V2.1 跨区多跳联想与加固包**：`topics/*.md` + `[[双链]]` 跨区主题页（`memory_topic`）、`memory_recall` 1 跳展开与中文无空格 2-gram 召回、多进程目录锁与防挂死 Hook IO、断链/孤儿/别名冲突体检；
- [x] **V2.2a 可视化记忆面板（MCP App）**：`ui/dashboard.html` 原生单文件面板（`aux_pane` + `global` 双入口，支持分工作区/关键词筛选、主题 `[[双链]]` 跳转、一键遗忘/恢复与清醒梦体检视图）；
- [x] **V2.2b 多端分片同步与冷备份包**：按设备分片写入（`memories/<deviceId>.jsonl`）、追加式墓碑遗忘、`scripts/sync.mjs` 私有 Git 同步与 `scripts/backup.mjs` 定时冷备份/还原。

## 🐱 哈基开源插件家族与联动

<div align="center">
  <a href="https://github.com/cishengfu/haji-agy-family">
    <img src="https://raw.githubusercontent.com/cishengfu/haji-agy-family/main/showcase/haji-family-showcase.gif" alt="哈基家族 Antigravity 开源七件套全家福宣传动图" width="760" />
  </a>
  <p>
    🎬 <a href="https://github.com/cishengfu/haji-agy-family">查看哈基家族主页、1080p 高清宣传片（MP4）与统一 DESIGN.md 设计规范 →</a>
  </p>
</div>

七款插件全部采用「毛绒简笔白猫」视觉与独立数据目录，**零侵入可单独安装**，组合使用时按需自动联动：

| 插件 | 仓库 | 核心定位 | 家族联动亮点 |
| :--- | :--- | :--- | :--- |
| **哈基秘书（当前项目）** | [`agy-memory`](https://github.com/cishengfu/agy-memory) | 跨工作区长期记忆、主题 `[[双链]]`、L3 原话双册归档与清醒梦体检 | 记忆核心中枢：与随笔条件联动防走歪，为信使直聊提供只读摘要，被随身哈基米全量加密带走 |
| **随身哈基米** | [`agy-pocket`](https://github.com/cishengfu/agy-pocket) | U 盘 AES-256-GCM 加密随身包、永久换机与借机零残留清痕还原 | 统一打包同步全家族插件、记忆库、随笔本、信使、哨兵与搬运工账本（强排凭据与暂存区），支持借机增量归巢合并 |
| **哈基随笔** | [`agy-scratchpad`](https://github.com/cishengfu/agy-scratchpad) | 零 Hook 侧边栏双栏 Markdown 暂存本与影子置顶常驻小抄 | 与哈基秘书条件性双写并只读探测墓碑自动清理，接收哈基信使一键转存情报 |
| **哈基信使** | [`agy-pulse`](https://github.com/cishengfu/agy-pulse) | 零 Token 多源主动巡检（GitHub/RSS/B站收藏夹·合集·视频列表/本地Git/Gmail入箱）、永久侧边栏消息流与双模对话 | 消息流不占主会话上下文；仅限本轮来信轻提醒；支持白名单 `autoPorter` 与气泡一键交给搬运工 |
| **哈基哨兵** | [`agy-ctx-guard`](https://github.com/cishengfu/agy-ctx-guard) | 独立左侧栏哨戒控制台：黄金舒适区水位、只读 SQLite 多会话收件箱、客观交付回执与插件开销审计 | 高水位时自动探测本机是否安装哈基秘书，已安装时跳过冗余交接提示，直接无缝新开会话交接 |
| **哈基的远视主义** | [`farsight`](https://github.com/cishengfu/farsight) | 轻量全局架构协作规则：先看终局、顺手留门、复核旧上限与排查必溯源全链路 | 配合哈基秘书沉淀架构决定，用哈基随笔承接显式标出的「暂缓项与预留门」 |
| **哈基搬运工** | [`agy-porter`](https://github.com/cishengfu/agy-porter) | 与哈基信使双层解耦的本地素材搬运、多盘只读存量认领防重下与个人图书馆入库执行中枢 | 接收哈基信使派单并回推批量完工摘要；支持独立无头 Worker、B 站最高画质无硬上限与跨盘原子落盘 |
