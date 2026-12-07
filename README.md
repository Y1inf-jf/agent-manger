# Agent Manager

本地多 CLI Agent 协作工作台与 DAG 自动化编排引擎——让**轻量单 CLI 实时对话/终端**与**复杂多 CLI 黑板协作、DAG 自动流水线**在同一个工作台内无缝共存。

---

## 核心特性

- **轻量单 CLI 与复杂 DAG 无缝共存**
  - 日常小任务直接开启单个 Live Session（支持结构化流式对话与原生交互式 PTY 终端），零工作流心智负担。
  - 遇到复杂开发或审查需求时，可在画布一键启动预设阵型（**双盲竞赛**、**执行 + 独立盲审**、**智能拆解**）或直接**按已有会话连线运行 DAG**；每个 DAG 节点本身就是一个可实时查看、授权审批与人工接管的 Live Session。
- **多协议 CLI 统一底座**
  - 原生支持 **ACP 常驻协议**（实时流式事件、交互式权限弹窗、`available_commands_update` 斜杠命令同步）、**无头流式模式**与**原生 PTY 终端**（`xterm.js` + `@lydell/node-pty`）。
  - Web 对话框支持 `/` 斜杠命令悬浮菜单（优先同步底层 CLI 上报命令，未握手前提供适配器内置常用命令兜底），并自动处理 `/compact` 上下文压缩识别与窗口占用回落显示。
- **透明上下文边界与项目黑板**
  - 支持跨 CLI 上下文挂载、本地文件/文本参考挂载、单轮注入回执（明确展示本轮注入与隔离的来源）及实时 Token 占比统计。
  - 提供基于 `BLACKBOARD.md` 与内置 stdio MCP 桥接的多 Agent 共享黑板，支持 `关闭 / 按需拉取 / 推目录` 与 `只读 / 提议审批 / 直写` 权限控制及版本锁定。
- **安全与工程可靠性**
  - 默认仅放行本机回环（loopback）`Origin` / `Host` 访问，并支持可选 `AGENT_MANAGER_TOKEN` 鉴权。
  - 基于 SQLite（`node:sqlite`）持久化运行与会话状态，支持启动崩溃状态自愈、工作流返修止损门禁以及节点失败后的人工接管续跑（`mark-passed`）。

---

## 支持的 CLI 适配器

| CLI 适配器 | Adapter ID | 支持协议 | 说明 |
| :--- | :--- | :--- | :--- |
| **Antigravity CLI** | `antigravity-cli` | ACP 常驻 / 流式 / PTY | 完整支持工具时间线、交互权限审批、动态模型与斜杠命令同步 |
| **Claude Code** | `claude-code` | 流式 JSON / PTY | 支持流式输出解析、MCP 黑板配置注入与斜杠命令列表同步 |
| **OpenCode** | `opencode` | ACP 常驻 / 流式 / PTY | 支持 ACP 常驻对话及独立运行目录隔离 |
| **ZCode** | `zcode` | 流式 / PTY | 可配合 [`scripts/zcode-login.ps1`](./scripts/zcode-login.ps1) 配置独立 CLI 凭据目录 |
| **Generic CLI** | `generic-cli` | 自定义模板（设 `AM_PROTOCOL=acp` 可走 ACP） | 支持自定义可执行文件、参数模板与 JSONL / 纯文本输出 |
| **Mock** | `mock` | 内置模拟 | 离线模拟代理，用于无外部 CLI 依赖的功能测试与工作流验证 |

---

## 架构概览

```mermaid
flowchart TB
  Web["Web 控制台 (React + Vite + xyflow + xterm.js)"]
  Daemon["Fastify Daemon (HTTP API + WebSocket)"]
  WE["WorkflowEngine (DAG 调度 / 止损门禁 / 人工接管)"]
  SE["SessionEngine (对话流 / 挂载注入 / /compact 识别)"]
  ACP["AcpManager (ACP JSON-RPC 常驻进程)"]
  PTY["PtyManager (node-pty + xterm-headless)"]
  BB["BlackboardService (BLACKBOARD.md + MCP Bridge)"]
  Store["SQLite (node:sqlite) & 本机 CLI 进程"]

  Web <-->|"REST + WS"| Daemon
  Daemon --> WE
  Daemon --> SE
  Daemon --> PTY
  Daemon --> BB
  WE -->|"驱动节点会话"| SE
  SE --> ACP
  SE --> BB
  SE --> Store
  ACP --> Store
  PTY --> Store
```

### Monorepo 目录结构

| 路径 | 职责 |
| :--- | :--- |
| [`packages/shared`](./packages/shared) | 领域模型 Zod Schema、预设 Playbook 模板、上下文预算与斜杠命令定义 |
| [`packages/adapters`](./packages/adapters) | 各 CLI 适配器封装、Windows 命令包装、进程树管理与输出解析 |
| [`apps/daemon`](./apps/daemon) | Fastify 后端、SQLite 持久化、Session/Workflow 引擎、ACP/PTY/黑板管理与测试 |
| [`apps/web`](./apps/web) | React 19 前端工作台（对话、PTY 终端、黑板管理、卡片与 DAG 连线画布） |

---

## 快速开始

### 环境要求

- **Node.js `>= 22.5`**（使用内置 `node:sqlite` 与 `node:test`）
- **npm `>= 10`**

### 安装依赖

```powershell
npm install
```

### 开发模式（前后端热更新）

```powershell
npm run dev
```

启动后访问 **`http://localhost:5173`**（Vite 会自动将 `/api` 和 `/ws` 代理至后端 `http://127.0.0.1:4310`）。

### 生产构建与运行

```powershell
npm run build
npm start
```

构建完成后访问 **`http://127.0.0.1:4310`**。

### 运行测试

```powershell
npm test
```

---

## 基本使用流程

1. **轻量任务（单 CLI）**：在左侧新建或选择绑定代码目录的项目 → 点击顶部 **「添加 CLI」** 创建自由会话 → 在 **「对话」**（输入 `/` 可唤起斜杠命令菜单）或 **「终端」** 视图直接工作。
2. **多 CLI 协同与黑板**：切到 **「画布」** 点击 **「连线共享」** 建立会话间的上下文挂载关系，或在 **「黑板」** 视图管理项目全局共享结论与提案审批。
3. **复杂 DAG 工作流**：在 **「画布」** 点击 **「新建工作流」** 选择阵型模板一键生成并启动，或对已连线的自由会话点击 **「按连线运行」** 按拓扑自动执行；运行中可双击任意节点切入对应的 Live Session 对话/终端实时干预，节点失败后可在人工修复完成时点击 **「已接管 · 标记通过并继续」** 唤醒下游。

---

## 环境变量

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `HOST` | `127.0.0.1` | 后端 Daemon 监听地址 |
| `PORT` | `4310` | 后端 Daemon 监听端口 |
| `AGENT_MANAGER_DATA_DIR` | `<cwd>/.agent-manager` | SQLite 数据库、会话运行日志、工作树与黑板存储目录 |
| `AGENT_MANAGER_TOKEN` | 未启用 | 可选本地 API / WebSocket 鉴权令牌（启用后需在请求头带 `Authorization: Bearer <token>` 或 `x-agent-manager-token`） |
