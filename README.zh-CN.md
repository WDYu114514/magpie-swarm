# Magpie Swarm (`magpie-swarm`)

**简体中文** | [English](./README.md)

一个用于 Antigravity 的零外部依赖插件，让 Antigravity（无论独立使用还是配合原生 `/swarm`）都能够发现本机 [Magpie](https://usemagpie.ai) 网关的模型与剩余配额，并指定任意本机 Magpie 网关模型运行单次子智能体或并行多模型蜂群（Swarm）。

## 安装

直接克隆到 Antigravity 全局插件目录即可自动发现加载：

```sh
git clone https://github.com/WDYu114514/magpie-swarm.git ~/.gemini/config/plugins/magpie-swarm
```

Windows PowerShell：

```powershell
git clone https://github.com/WDYu114514/magpie-swarm.git "$HOME\.gemini\config\plugins\magpie-swarm"
```

## 架构与文件说明

- **`plugin.json` / `assets/logo.svg`**：插件清单与图标。
- **`mcp_config.json`**：注册零依赖 stdio MCP 服务端（`node`），按 `PLUGIN_ROOT`、当前工作目录或 `~/.gemini/config/plugins/magpie-swarm/server/index.mjs` 顺序解析入口。
- **`server/index.mjs`**：MCP 工具注册入口，通过标准输入输出 JSON-RPC 2.0（`server/protocol.mjs`）暴露 11 个工具。
- **`server/native-models.mjs`**：Antigravity 原生内置 Gemini 模型目录（`antigravity/inherit`、`antigravity/pro`、`antigravity/flash`、`antigravity/flash_lite`），支持与 Magpie 网关模型混合编排。
- **`server/presets.mjs`**：持久化默认模型与角色预设（`presets.json`），在 MCP 服务端与侧边栏 UI 之间实时共享。
- **`server/magpie-client.mjs`**：Magpie HTTP 客户端，对接 `/api/hello`、`/v1/models`、`/v1/magpie/quotas`、`/v1/magpie/route` 与 `/v1/chat/completions`（支持 `X-Magpie-Session` 路由追踪与配额错误识别）。
- **`server/worker-tools.mjs`**：工作区沙箱工具（`readonly` 模式提供 `read_file`、`list_dir`、`search_text`、`post_board`、`read_board`；`readwrite` 模式额外开放 `write_file`、`edit_file`、`run_command`）。
- **`server/swarm-manager.mjs`**：并行蜂群调度器，持久化保存 `board.jsonl`、`members.json` 与各 worker 会话历史，支持 `@mention` 唤醒、事件驱动等待、`git worktree` 隔离以及保留上下文热切换模型。
- **`sidecars/magpie_board/`**：Antigravity 侧边栏可视化面板（Sidecar），提供按渠道分组的下拉选模、角色预设管理、配额概览、Worker 状态与内联热切模以及实时消息板。
- **`skills/magpie-swarm/SKILL.md` 与 `rules/AGENTS.md`**：指导 Agent 按配额选择模型、隔离工作区以及在配额耗尽时热切换模型。

## 侧边栏可视化面板（Sidecar）

在 Antigravity 侧边栏打开 **Magpie Swarm** 面板即可：
- 通过按渠道分组的下拉框为默认子智能体及各角色（`architect`、`coder`、`reviewer`、`researcher` 或自定义角色）自由选配 Magpie 模型与推理强度，选项上直接显示剩余配额。
- 点击 **保存配置** 写入共享 `presets.json`，或点击 **发送配模到对话** 将当前角色配模直接发送给当前会话的 Agent。
- 可视化新建蜂群、点击角色预设快速启动 Worker、实时查看步数/Tokens/实际路由，并在界面上直接对单个 Worker 热切模型、Kill 或在消息板上 `@` 成员。

## MCP 工具列表

| 工具名 | 说明 |
|---|---|
| `magpie_models` | 列出本机 Magpie 网关可用模型及各提供商剩余配额。 |
| `magpie_subagent_run` | 使用任意 Magpie 网关模型运行单次子智能体，返回回复、实际路由与 token 用量。 |
| `magpie_swarm_create` | 初始化一个新的 Magpie 并行蜂群会话与共享消息板。 |
| `magpie_swarm_add` | 添加单个或一组（`n` / `tasks`）指定 Magpie 模型的 worker 并立即并行启动。 |
| `magpie_swarm_status` | 查看各成员状态（`working`/`waiting`/`error`/`killed`）、用量与路由信息。 |
| `magpie_swarm_post` | 向共享消息板发送消息并唤醒被 `@` 提及的 worker。 |
| `magpie_swarm_board` | 读取序号 `since` 之后的消息板内容。 |
| `magpie_swarm_wait` | 事件驱动等待 `any_post`、`mention_coordinator` 或全体 `idle`。 |
| `magpie_swarm_model` | 为 `waiting` 或 `error` 状态的 worker 热切换 Magpie 模型并保留历史继续执行。 |
| `magpie_swarm_kill` | 终止指定 worker（或分片组）并按需清理对应的 `git worktree`。 |
| `magpie_presets` | 读取或更新与侧边栏 UI 共享的默认模型及角色预设。 |

## 可选环境变量

- `MAGPIE_BASE_URL`：覆盖 Magpie 网关地址（默认读取 `~/.config/magpie/gateway.json` 的 `url`，否则回退到 `http://127.0.0.1:3425`）。
- `MAGPIE_API_KEY`：当网关开启鉴权时传入的 Bearer Token。
- `MAGPIE_SWARM_STATE_DIR`：覆盖蜂群持久化状态目录（默认 `~/.gemini/antigravity/plugin_data/magpie-swarm`）。

## 本地验证

运行自动化测试套件（使用本地 Mock HTTP 服务，无外部依赖）：

```sh
npm test
```

或直接执行：

```sh
node --test tests/magpie-swarm.test.mjs
```

## 许可证

[MIT](./LICENSE)
