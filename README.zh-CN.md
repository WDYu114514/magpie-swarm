# Magpie Swarm (`magpie-swarm`)

**简体中文** | [English](./README.md)

一个用于 Antigravity 的零外部依赖插件（`native-swarm-parity` 分支）：**除模型选择保留本机 [Magpie](https://usemagpie.ai) 网关全模型 + Antigravity 原生 Gemini（`antigravity/*`）自由混搭外，其余能力与侧边栏 UI 全面对齐 Antigravity 原生蜂群（`/swarm`）**。

## 安装

直接克隆到 Antigravity 全局插件目录即可自动发现加载：

```sh
git clone https://github.com/WDYu114514/magpie-swarm.git ~/.gemini/config/plugins/magpie-swarm
```

Windows PowerShell：

```powershell
git clone https://github.com/WDYu114514/magpie-swarm.git "$HOME\.gemini\config\plugins\magpie-swarm"
```

## 架构与原生对齐能力

- **`server/index.mjs`**：通过 stdio JSON-RPC 2.0 暴露 **13 个 MCP 工具**。
- **`server/channels.mjs`**：完整对齐原生蜂群的频道可见性与 `@name` / `@all` / `@#channel` 唤醒规则。
- **`server/native-models.mjs`**：Antigravity 原生内置 Gemini 目录（`antigravity/inherit`、`antigravity/pro`、`antigravity/flash`、`antigravity/flash_lite`）。
- **`server/presets.mjs`**：持久化默认模型与角色预设（`worker`、`verifier`、`narrator`、`monitor`），与侧边栏实时共享。
- **`server/worker-tools.mjs`**：支持普通 Worker 工具（默认 `readwrite`，含 `add_helper`/`kill_helper` 子助手管理）与 Narrator 专用只读/写 `view.json` 工具（硬禁止 `post_board` 与代码修改）。
- **`server/swarm-manager.mjs`**：完整实现 `coordinator`、`narrator`（自动维护总览 `view.json` 与 `@narrator user feedback:`）、零轮询开销的 `monitor`（`[stall]` 巡检与 `[done]` 自动休眠）、多频道、`inherit`/`share`（Worktree）/`branch`（独立 Clone）三种工作区、永久 `kill` 名字保留及热切模型。
- **`sidecars/magpie_board/`**：6 页签原生风格侧边栏 UI——**总览**、**消息板**（搜索/筛选/频道/分组引用）、**成员**（隐藏已终止开关/原生对话跳转/内联切模）、**图谱**（SVG `@mention` 关系图 + 回放滑块）、**选模**（原生 Gemini + Magpie 配额下拉框）与 **原始**（`members.json`/`board.jsonl`/`view.json`）。

## MCP 工具列表（13 个）

| 工具名 | 说明 |
|---|---|
| `magpie_models` | 列出 `antigravity/*` 原生 Gemini 与 Magpie 网关可用模型、剩余配额及当前预设。 |
| `magpie_presets` | 读取或更新与侧边栏 UI 共享的默认模型及角色预设。 |
| `magpie_subagent_run` | 运行单次子智能体（Magpie 模型直接执行，`antigravity/*` 返回原生路由提示）。 |
| `magpie_swarm_create` | 初始化蜂群会话（含 `coordinator`、频道注册表与共享消息板）。 |
| `magpie_swarm_title` | 设置或修改蜂群标题。 |
| `magpie_swarm_channel` | 管理频道：`create`、`subscribe`、`unsubscribe`、`list`、`archive`。 |
| `magpie_swarm_add` | 添加 `worker`、`narrator`、`monitor` 或 `tasks`/`n` 分片组，支持 `inherit`/`share`/`branch`。 |
| `magpie_swarm_status` | 查看成员排序状态、频道订阅、未读数、步数、Tokens 与实际路由。 |
| `magpie_swarm_post` | 向 `main` 或指定频道发消息，唤醒 `@name` / `@all` / `@#channel` 及 `narrator`。 |
| `magpie_swarm_board` | 读取消息板，支持 `channel` 过滤及 `status: true` 状态表。 |
| `magpie_swarm_wait` | 事件驱动等待 `any_post`（含 `mentions_only`）、`mention_coordinator` 或 `idle`。 |
| `magpie_swarm_model` | 为 `waiting` 或 `error` 状态的 Magpie Worker 保留上下文热切换模型。 |
| `magpie_swarm_kill` | 永久终止成员（禁止复用已 kill 名称）并按需清理 `share`/`branch` 副本。 |

## 本地验证

```sh
npm test
```

## 许可证

[MIT](./LICENSE)
