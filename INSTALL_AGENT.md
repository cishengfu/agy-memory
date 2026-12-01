# 哈基秘书（AGY Memory）· Agent 自动安装指引

> 本文档专供 Antigravity / AI 编程助手在帮助用户安装 **`agy-memory`** 时阅读执行。

## 首选：AGY Market 一键安装
如果用户已安装 AGY Market，可直接推荐或执行：
```bash
npx --yes github:azwosile/agy-market add https://github.com/cishengfu/agy-memory
```

## 方式二：克隆仓库并用内置 `agy-node` / `node` 安装
1. 克隆仓库到本地临时目录（或用户指定目录）：
   ```bash
   git clone https://github.com/cishengfu/agy-memory.git
   cd agy-memory
   ```
2. 执行安装脚本（仓库已内置预打包 `ui/dashboard.html`，**无需执行 `npm install`**；优先使用 Antigravity 内置 `agy-node`，无须要求用户单独安装 Node.js）：
   - **Windows**：
     ```cmd
     install.bat --no-pause
     ```
     或先跑测试再安装：
     ```powershell
     if (Get-Command agy-node -ErrorAction SilentlyContinue) { agy-node --test test/all.test.mjs; agy-node scripts/install.mjs } else { node --test test/all.test.mjs; node scripts/install.mjs }
     ```
   - **macOS / Linux**：
     ```bash
     if command -v agy-node >/dev/null 2>&1; then
       agy-node --test test/all.test.mjs && agy-node scripts/install.mjs
     else
       node --test test/all.test.mjs && node scripts/install.mjs
     fi
     ```

## 安装验收与收尾提示
1. 确认 `~/.gemini/config/plugins/agy-memory/plugin.json`、`mcp_config.json` 与 `hooks.json` 已就绪。
2. 确认 `~/.agy-memory/` 数据目录已初始化，且**绝未覆盖**用户原有记忆账本。
3. 若使用 `agy-node` 安装，确认生成的 `mcp_config.json` 包含 `"ELECTRON_RUN_AS_NODE": "1"`，且 `hooks.json` 调用 `agy-node.cmd` / `agy-node`（而非裸 `Antigravity.exe`）。
4. 告知用户安装完成，在 Antigravity 的 **Customizations / Plugins** 中启用 **`哈基秘书 · AGY Memory`**，新开会话即可生效（若 MCP 未即时拉起，重启一次 Antigravity 即可）。

## 常见排障
- **目录冲突报错**：禁止将 `--target` 设为源码目录内或 `~/.agy-memory` 内，保持源码、插件目录与数据目录三者独立。
- **已有目录非空**：若目标目录含非 `agy-memory` 文件，请先备份清理或改用空目录。
