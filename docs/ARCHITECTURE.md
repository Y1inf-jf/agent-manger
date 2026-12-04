# Agent Manager — 架构与数据模型设计

> 把「AI 管理学」编译为可运行的本地多 CLI Agent 组织调度系统

---

## 一、产品定位与核心原语

**Agent Manager** 是一个**本地优先（Local-first）的多 CLI Agent 智能组织调度台**。  
它不试图把多个 Agent 揉进同一个聊天窗口，也不只做静态的任务看板，而是把“管理大规模异构智能”的核心动作抽象为可配置、可观测、可沉淀的系统原语。

**核心衡量指标**：在不增加人类注意力负担的前提下，持续放大可并行驾驭的智能规模与正确产出率。

### 从“AI 管理学”到系统原语的映射

| AI 管理学维度 | 对应的系统原语 | 运行时机制 |
| :--- | :--- | :--- |
| **问题定义与拆解** | `Planner Node` + 审图阶段（Draft Review） | 将模糊目标拆成带依赖、隔离边界与验收标准的 `WorkflowGraph`；人审图确认后再调度 |
| **拆开复杂世界（隔离 vs 共享）** | `DAG Engine` + `ContextSharePolicy`（推 + 拉双通道） | 边级与节点级声明“能不能共享、何时解锁、共享什么粒度”，默认硬隔离 |
| **建立真值（防回音室）** | `Verification Gate` | 支持**确定性命令校验**（编译/单测/Schema）与**强制隔离上游推理的独立盲审 Agent** |
| **配置智能（边际收益）** | `Router` + `StopLossPolicy` | 按任务类型/风险路由至不同 CLI 与模型档位；限定最大轮次、预算与超时，到期止损 |
| **制度沉淀** | `CompiledPolicyRule` + `Blueprint` | 将人工拍板过的判断优先编译为硬约束（门禁脚本、工具禁令、轮次阈值），其次才是补充 Prompt |
| **治理与红线** | `Attention Inbox` + 审计日志 | 仅在触发红线、止损或权限申请时集中弹窗待批；全程保留注入清单、屏蔽清单与决策审计 |

---

## 二、总体系统架构

```mermaid
flowchart TB
  subgraph UI["表现层 Web UI (React + Vite + Tailwind)"]
    Canvas["编排画布 (React Flow)"]
    Inbox["审批收件箱 (Attention Inbox)"]
    Inspector["上下文审计与 Diff 台"]
    Registry["Agent 注册与模板库"]
    PtyView["终端接管窗 (xterm.js)"]
  end

  subgraph Daemon["控制面 Orchestrator Daemon (Node.js + Fastify + WebSocket)"]
    Scheduler["DAG 调度引擎"]
    PlannerRouter["Planner & Router"]
    StopLoss["止损与边际收益守卫"]
    ContextHub["Context Hub (推通道包构建 + 裁剪)"]
    McpServer["内置鉴权 MCP Server (拉通道)"]
    DB[("SQLite (state.db) + .agent-manager/ 产物仓")]
  end

  subgraph Exec["执行面 Workspace & CLI Adapter Layer"]
    WorktreeMgr["Git Worktree / 独立目录隔离器"]
    Claude["Claude Code Adapter (claude)"]
    Agy["Antigravity CLI Adapter (agy)"]
    OpenCode["OpenCode Adapter (opencode)"]
    ZCode["ZCode Adapter (zcode)"]
    Fallback["Generic CLI / PTY & Mock Adapter"]
  end

  UI <-- "REST + WebSocket 事件流" --> Daemon
  Scheduler --> PlannerRouter
  Scheduler --> StopLoss
  Scheduler --> ContextHub
  Scheduler --> WorktreeMgr
  Scheduler --> DB
  ContextHub --> McpServer
  WorktreeMgr --> Claude
  WorktreeMgr --> Agy
  WorktreeMgr --> OpenCode
  WorktreeMgr --> ZCode
  WorktreeMgr --> Fallback
  McpServer -. "Per-Node 签名凭证 (stdio / SSE)" .-> Claude
  McpServer -. "Per-Node 签名凭证" .-> Agy
  McpServer -. "Per-Node 签名凭证" .-> OpenCode
  McpServer -. "Per-Node 签名凭证" .-> ZCode
```

### 技术栈选型依据

- **全栈 TypeScript（npm workspaces Monorepo）**：前后端共享一套 Zod + TypeScript 领域模型，避免“画布配置 Schema”与“Daemon 调度器”双端漂移。
- **Web UI + 本地常驻 Daemon**：通过浏览器访问 `localhost`，在 Windows / macOS / Linux 下迭代速度最快；后续如需独立桌面客户端，可直接用 Tauri 套壳。
- **Node 22 内置 `node:sqlite`（`DatabaseSync`，WAL 模式）+ 本地文件系统**：零外部数据库和 C++ 编译依赖，元数据入库、大文件产物与 NDJSON 日志落盘，便于在 Windows 上开箱即用。
- **`@modelcontextprotocol/sdk` 官方 TS SDK**：原生支撑内置鉴权 MCP Server 与节点级动态上下文拉取。

---

## 三、核心数据模型（TypeScript Schema 与 SQLite 设计）

以下核心领域类型存放于 `packages/shared/src/schema/`，由 Daemon、Adapters 与 Web UI 共用。

### 3.1 Agent 注册与能力画像（`AgentProfile`）

```ts
export type AdapterKind =
  | 'claude-code'
  | 'antigravity-cli'
  | 'opencode'
  | 'zcode'
  | 'generic-cli'
  | 'mock';

export type CostTier = 'low' | 'medium' | 'high';

export interface AgentProfile {
  id: string;
  name: string;                          // 例如: "Claude-Architect", "ZCode-Coder"
  adapter: AdapterKind;
  executablePath: string;                // 支持绝对路径或命令名，Windows 下处理 .ps1/.cmd
  defaultModel?: string;                 // 如 "sonnet", "anthropic/claude-sonnet-4-5"
  costTier: CostTier;
  capabilities: string[];                // ["planning", "coding", "review", "research"]
  defaultPermissionMode: 'plan' | 'accept-edits' | 'guarded' | 'auto-approve';
  maxConcurrency: number;
  extraArgs?: string[];
  env?: Record<string, string>;
  health: {
    status: 'ready' | 'missing' | 'error';
    version?: string;
    detail?: string;
    checkedAt?: string;
  };
}
```

### 3.2 任务图、节点与核心策略（`WorkflowGraph` & `ContextSharePolicy`）

```ts
export type NodeKind = 'planner' | 'agent' | 'router' | 'gate' | 'aggregator';
export type WorkspaceMode = 'git-worktree' | 'isolated-dir' | 'shared-readonly';

export interface WorkflowGraph {
  id: string;
  name: string;
  description?: string;
  repoRoot: string;
  baseBranch?: string;
  nodes: TaskNode[];
  edges: ContextEdge[];
  globalStopLoss?: StopLossPolicy;
  createdAt: string;
  updatedAt: string;
}

export interface TaskNode {
  id: string;
  kind: NodeKind;
  title: string;
  promptTemplate: string;
  assignedProfileId?: string;
  routingPolicy?: RoutingPolicy;
  workspaceMode: WorkspaceMode;
  stopLoss?: StopLossPolicy;
  gateConfig?: VerificationGateConfig;
  mcpAccess?: McpContextAccess;
  position: { x: number; y: number };
}

export type EdgeKind = 'dependency_only' | 'context_flow' | 'review_loop';

export type ContextShareMode =
  | 'isolated'            // 完全隔离：仅控制执行顺序，不传递任何上下文
  | 'artifact_only'       // 仅传递最终注册产物（隐去思考过程与工具日志）
  | 'summary'             // 传递经 Context Hub 压缩后的结构化摘要
  | 'diff_only'           // 仅传递 git diff 补丁
  | 'structured_fields'   // 仅抽取指定 JSON 字段
  | 'full_trace';         // 完整文本与工具调用记录（谨慎开启）

export type ContextShareTiming =
  | 'on_start'              // 目标节点启动时打包注入
  | 'on_all_upstream_done'  // 所有入边上游完成后汇聚解锁（如双盲写后对比）
  | 'on_verify_fail'        // 仅在验证门禁失败打回时注入审查意见
  | 'on_human_approve'      // 人工在审批箱放行后才注入
  | 'on_demand_mcp';        // 不预注入，运行中通过鉴权 MCP 工具按策略拉取

export interface ContextFilter {
  artifactNames?: string[];
  includeGlobs?: string[];
  stripToolOutputs?: boolean;
  maxTokens?: number;
  fields?: string[];
}

export interface ContextSharePolicy {
  shareMode: ContextShareMode;
  timing: ContextShareTiming;
  filter?: ContextFilter;
  loopGuard?: {
    maxRounds: number;
    blockOnlySeverity: 'critical' | 'high' | 'any';
  };
}

export interface ContextEdge {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  edgeKind: EdgeKind;
  policy: ContextSharePolicy;
}

export interface McpContextAccess {
  enabled: boolean;
  allowPeerArtifacts: boolean;
  readableNodeIds: string[];
  unlockCondition: 'always' | 'after_peers_done' | 'after_human_approve';
}
```

### 3.3 路由、止损、真值门禁与运行时实体

```ts
export interface RoutingRule {
  id: string;
  when: {
    taskTypes?: string[];
    riskLevel?: 'low' | 'medium' | 'high';
    costTier?: CostTier;
    keywords?: string[];
  };
  targetProfileId: string;
  modelOverride?: string;
}

export interface RoutingPolicy {
  rules: RoutingRule[];
  fallbackClassifierProfileId?: string; // 规则未命中时用低成本模型分类
  defaultProfileId: string;
}

export interface StopLossPolicy {
  maxRounds?: number;
  maxBudgetUsd?: number;
  maxDurationMs?: number;
  onExceed: 'pause_for_human' | 'fallback_profile' | 'stop_with_best';
  fallbackProfileId?: string;
}

export interface VerificationGateConfig {
  type: 'command' | 'blind_review' | 'human_approval';
  command?: string;                      // 如 "pnpm test && pnpm typecheck"
  reviewerProfileId?: string;
  isolateUpstreamReasoning: boolean;     // 默认 true：盲审强制隔离上游推理过程
  passCriteria: string;
}

export type RunStatus =
  | 'draft' | 'running' | 'paused_for_approval'
  | 'completed' | 'stopped_by_guard' | 'failed' | 'cancelled';

export interface RunRecord {
  id: string;
  graphId: string;
  goal: string;
  status: RunStatus;
  totalBudgetUsd?: number;
  spentUsd: number;
  startedAt: string;
  finishedAt?: string;
}

export interface NodeExecution {
  id: string;
  runId: string;
  nodeId: string;
  round: number;
  profileId: string;
  status: 'pending' | 'waiting_barrier' | 'running' | 'waiting_approval' | 'passed' | 'failed' | 'stopped';
  workspacePath: string;
  branchName?: string;
  briefPath?: string;                    // 静态推通道生成的只读 Context Brief
  injectedSources: string[];             // 审计：实际可见的上游节点/产物 ID
  blockedSources: string[];              // 审计：被策略屏蔽的上游节点 ID
  usage: {
    inputTokens?: number;
    outputTokens?: number;
    costUsd?: number;
    durationMs?: number;
  };
  logPath: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface ContextArtifact {
  id: string;
  runId: string;
  nodeId: string;
  round: number;
  name: string;
  kind: 'markdown' | 'json' | 'diff' | 'file_ref';
  filePath: string;
  summary?: string;
  sha256: string;
  createdAt: string;
}

export interface ApprovalItem {
  id: string;
  runId: string;
  nodeId: string;
  reason: 'draft_review' | 'permission_request' | 'stop_loss_triggered' | 'gate_escalation' | 'human_gate';
  riskLevel: 'low' | 'medium' | 'high';
  title: string;
  summary: string;
  payload: Record<string, unknown>;
  status: 'pending' | 'approved' | 'rejected' | 'modified';
  resolutionNote?: string;
  compileAsRule?: boolean;               // 是否同时沉淀为制度规则
  createdAt: string;
  resolvedAt?: string;
}

export interface CompiledPolicyRule {
  id: string;
  name: string;
  sourceApprovalId?: string;
  enforcement: 'hard_constraint' | 'soft_prompt';
  constraintType: 'verify_command' | 'disallowed_tools' | 'loop_limit' | 'edge_isolation' | 'prompt_append';
  ruleSpec: Record<string, unknown>;
  enabled: boolean;
  createdAt: string;
}

export interface DispatchSkill {
  id: string;
  name: string;                          // 如 "全栈功能拆解指派技能"
  slug: string;                          // 对应 .agent-manager/skills/<slug>.skill.md
  description: string;
  triggerKeywords: string[];             // 目标包含这些关键词时自动提示/命中
  autoRunMode: 'assisted' | 'auto';      // assisted=自动拆解并填好指派由人确认; auto=全自动开跑
  decompositionGuide: string;            // 拆解结构与边界指导
  subtaskTemplates: Array<{
    roleKey: string;
    titlePattern: string;
    taskType: string;
    workspaceMode: WorkspaceMode;
    promptHint: string;
  }>;
  routingRules: Array<{
    taskType: string;
    keywords?: string[];
    targetProfileId: string;
    reason?: string;
  }>;
  contextRules: Array<{
    fromTaskType: string;
    toTaskType: string;
    policy: ContextSharePolicy;
  }>;
  defaultStopLoss?: StopLossPolicy;
  markdownPath: string;
  createdAt: string;
  updatedAt: string;
}
```

### 3.4 SQLite 表结构与本地工作目录布局

**SQLite 核心表**（存放于 `.agent-manager/state.db`）：

- `agent_profiles`：注册的 CLI 配置文件与最近健康检查结果
- `dispatch_skills`：人机协同后编译沉淀的可复用拆解指派 Skill
- `runs`：每次执行的全局状态、目标与累计费用
- `node_executions`：节点逐轮执行记录、注入/屏蔽审计、Token 与耗时
- `context_artifacts`：节点注册的标准化产物索引与摘要缓存
- `approval_items`：审批收件箱队列与人工决策记录
- `policy_rules`：从历史经验编译固化的硬/软制度规则
- `audit_events`：全链路不可变事件流（用于回放与排错）

**本地磁盘隔离目录布局**：

```text
.agent-manager/
├── state.db
└── runs/
    └── <runId>/
        ├── worktrees/
        │   ├── <nodeId-A>/        # git worktree 或独立隔离目录
        │   └── <nodeId-B>/
        ├── briefs/
        │   └── <nodeId>.md        # Context Hub 组装的只读上下文包
        ├── artifacts/
        │   └── <nodeId>/          # 节点产出的标准化产物
        └── logs/
            └── <nodeId>.ndjson    # 统一标准化事件流日志
```

---

## 四、上下文隔离与共享引擎（推 + 拉双通道）

本地 CLI 与纯 API 调用最大的区别在于：**CLI 自身维护了对话历史和文件系统访问权限**。如果不做系统层约束，只靠 Prompt 要求“别去看隔壁目录”，Agent 很容易在探索仓库时越界读到兄弟节点的产出或思考草稿。因此必须以**硬隔离为底座 + 推拉双通道精准放行**。

### 4.1 硬隔离底座

1. **目录级隔离**：每个写代码节点分配独立 `git worktree`；纯研究/方案节点分配独立空工作区或只读基线工作区，**禁止挂载其他并行兄弟节点的 `worktree` 路径**。
2. **会话级隔离**：每次节点执行都强制开启全新独立 Session（禁止隐式 `--continue`），确保不会继承上一个不相干任务的局部记忆。
3. **审计双清单**：每次调度节点前，`Context Hub` 明确计算出 `injectedSources`（允许看到谁）和 `blockedSources`（隔离了谁）并写入 `node_executions`，让用户随时能查清“它当时到底看到了什么”。

### 4.2 通道 A：静态推（Context Packet Builder）

适用于启动前即可确定可见范围的场景（`on_start`、`on_all_upstream_done`、`on_verify_fail`、`on_human_approve`）：

1. 检查目标节点的所有入边 `ContextEdge`；
2. 过滤出满足当前 `timing` 的上游边（若边为 `isolated`，直接跳过并记入 `blockedSources`）；
3. 按 `shareMode` 提取数据：`artifact_only` 只取目标产物、`diff_only` 只取 `git diff`、`summary` 取压缩摘要、`structured_fields` 只抽取指定字段；
4. 执行 `filter` 裁剪（移除冗余工具输出、按 `maxTokens` 截断）；
5. 写入只读文件 `.agent-manager/runs/<runId>/briefs/<nodeId>.md`，在启动 CLI 时通过附件或系统提示注入。

### 4.3 通道 B：动态拉（Per-Node 鉴权内置 MCP Server）

适用于长程任务中需要“执行到某个节点/阶段后才解锁同行产物”的场景（`on_demand_mcp`）：

- Orchestrator Daemon 启动本地 MCP Server，并在派生某个节点 CLI 时，为其生成**仅含当前 `(runId, nodeId)` 签名 Token 的临时 MCP 配置**。
- MCP Server 暴露 4 个核心工具：
  - `list_visible_artifacts`：仅列出当前时刻策略允许该节点看到的产物清单
  - `read_artifact`：按策略读取允许的内容；若处于盲写锁定期，服务端直接返回 `ACCESS_DENIED (当前阶段处于上下文隔离锁定)`
  - `publish_artifact`：将当前节点的正式成果注册进 `context_artifacts`，供下游使用
  - `request_human_decision`：向审批收件箱提交阻塞决策请求，并挂起当前节点等待恢复

### 4.4 典型工作流时序：双盲写 → 汇聚 → 独立盲审 → 2 轮止损

```mermaid
sequenceDiagram
  actor User as 管理者
  participant Orch as Orchestrator Daemon
  participant Claude as Claude Code (方案A)
  participant OpenCode as OpenCode (方案B)
  participant Agy as Antigravity CLI (汇聚)
  participant ZCode as ZCode (盲审)

  User->>Orch: 提交目标并确认 DAG 草案
  par 阶段1：上下文硬隔离并行盲写
    Orch->>Claude: 独立 worktree + 新 Session (blocked: OpenCode)
    Orch->>OpenCode: 独立 worktree + 新 Session (blocked: Claude)
  end
  Claude-->>Orch: publish_artifact(plan_a.md)
  OpenCode-->>Orch: publish_artifact(plan_b.md)
  Note over Orch: 入边 timing=on_all_upstream_done 满足
  Orch->>Orch: Context Hub 打包 plan_a + plan_b (仅产物, 去思考过程)
  Orch->>Agy: 注入 briefs/aggregator.md 启动汇聚对比
  Agy-->>Orch: publish_artifact(merged_solution)
  Note over Orch: 阶段3：isolateUpstreamReasoning=true 盲审
  Orch->>ZCode: 仅注入 merged_solution (屏蔽前序推理过程)
  ZCode-->>Orch: 评审发现问题 (Round 1 未通过)
  Orch->>Agy: timing=on_verify_fail 注入评审意见返修
  Agy-->>Orch: 提交修改 (Round 2)
  ZCode-->>Orch: 仍有中低风险建议，达到 maxRounds=2
  Note over Orch: StopLossPolicy 触发止损熔断
  Orch->>User: 推送至 Attention Inbox (含差异摘要与放行建议)
```

---

## 五、四大本地 CLI Adapter 规范（基于本机实测）

统一抽象接口存放于 `packages/adapters/src/types.ts`：

```ts
export interface UnifiedAgentEvent {
  timestamp: string;
  runId: string;
  nodeId: string;
  type:
    | 'status'
    | 'text_delta'
    | 'tool_call'
    | 'tool_result'
    | 'artifact'
    | 'usage'
    | 'permission_request'
    | 'completed'
    | 'error';
  payload: Record<string, unknown>;
}

export interface InvocationSpec {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  stdinPrompt?: string;           // 长 Prompt 优先走 stdin，规避 Windows 命令行长度限制
  tempFilesToCleanup: string[];
}

export interface AgentAdapter {
  readonly kind: AdapterKind;
  healthCheck(executablePath: string): Promise<AgentProfile['health']>;
  buildInvocation(ctx: {
    profile: AgentProfile;
    node: TaskNode;
    execution: NodeExecution;
    prompt: string;
    briefPath?: string;
    mcpConfigPath?: string;
    jsonSchema?: Record<string, unknown>;
  }): Promise<InvocationSpec>;
  parseLine(line: string): UnifiedAgentEvent | null;
  cancel(pid: number): Promise<void>;
}
```

### 四大 CLI 核心参数与隔离策略对照表

| CLI 工具 | 本机实测状态 | 非交互 JSON 流模式 | 上下文隔离与 MCP 注入方案 | 路由 / 预算 / 权限控制 |
| :--- | :--- | :--- | :--- | :--- |
| **Claude Code** (`claude`) | 已就绪 (`C:\nvm4w\nodejs\claude.ps1`) | `claude -p --output-format stream-json --verbose --include-partial-messages` | `--no-session-persistence --strict-mcp-config --mcp-config <node-mcp.json>`；盲审可加 `--bare` 或 `--restricted`；`--append-system-prompt` 注入 Brief | `--model`、`--effort`、`--max-budget-usd`、`--json-schema`（非常适合充当 **Planner / Router**）、`--permission-mode`、`--disallowed-tools` |
| **Antigravity CLI** (`agy`) | 已就绪 (`%LOCALAPPDATA%\agy\bin\agy.exe`；注意 Windows `PATH` 若为未展开的 `%LOCALAPPDATA%\agy\bin` 需由适配器展开识别) | 单次：`agy -p --output-format stream-json --add-dir <worktree-abs>`；常驻：`agy acp` | 使用 `--add-dir` 严格锁定当前节点工作目录；可用 `--settings <json-or-file>` 覆盖单次运行配置，或使用 `agy mcp add` 管理 MCP | `--model`、`--effort`、`--json-schema`、`--mode <accept-edits\|auto\|plan>`、`--dangerously-skip-permissions` |
| **OpenCode** (`opencode`) | 已就绪 (`C:\nvm4w\nodejs\opencode.ps1`) | `opencode run --format json --standalone -m <provider/model> --file <brief.md> --auto` | 在节点独立 `worktree` 内生成仅含该节点凭证的 `opencode.json` 来注入 MCP；长期可切至 `opencode acp`（标准 ACP JSON-RPC） | `-m <provider/model>`、`--agent <name>`、`--auto`；**Windows 注意**：会写日志到 `%USERPROFILE%\.local\share\opencode\log`，需确保目录可写或设置 `XDG_DATA_HOME` |
| **ZCode** (`zcode` v0.18.0) | 已就绪 (`C:\Users\82460\.local\bin\zcode.cmd`) | 单次：`zcode -p --json --cwd <worktree> --workflow-mode disabled --attach <brief.md>`；常驻：`zcode app-server --stdio` | 在节点 `worktree` 生成局部 `zcode.json` 注入 MCP；**强制 `--workflow-mode disabled`** 防止 ZCode 内部私自派生不受编排器管控的子工作流 | `--mode <build\|edit\|plan\|yolo\|guarded>`、`--disallowed-tools`、`--total-tokens-reminder on` |
| **Generic / Mock** | 内置兜底 | Shell 命令流或确定性事件模拟器 | 通过独立目录 + 环境变量注入 Brief Path | `MockAdapter` 零 Token 消耗，专门用于验证 DAG 调度、上下文锁与止损规则 |

---

## 六、任务拆分、路由、止损与制度沉淀机制

### 6.1 任务拆分（Planner + 人工审图）

1. 用户输入自然语言目标后，调度器先运行 `Planner` 节点（优先路由至支持 `--json-schema` 的 Claude Code，输出严格校验的 `WorkflowGraph` JSON）。
2. 系统不直接开跑，而是将运行置为 `draft` 状态并推入画布（**Draft Review**）。
3. 管理者在画布上直观检查：哪两个节点应该**断掉上下文连线以保住独立性**、哪条边需要改成**汇聚后仅传递产物**、哪一步需要加挂**盲审门禁**。确认后点击 `Start Run` 才真正消耗算力并发执行。

### 6.2 两级智能路由（Router）

1. **第一级（确定性规则路由，0 额外 Token）**：匹配节点标签、风险等级（低/中/高）、是否涉及代码修改、成本档位（`low`/`medium`/`high`），直接映射到预设 `AgentProfile` 与模型参数。
2. **第二级（语义回退路由）**：仅当规则表未命中时，调用一个低成本分类 Profile，根据任务描述与各 Agent 的 `capabilities` 给出路由结果与理由。

### 6.3 止损与边际收益熔断（Stop-Loss Guard）

- **轮次上限（`maxRounds`）**：审查-返修环路超过设定轮次（例如默认 2 轮）立即停止自动打回。
- **严重度降级过滤（`blockOnlySeverity`）**：第 1 轮可拦截全部问题；第 2 轮起仅 `critical` 阻塞上线，低优先级建议记入报告而非继续烧 Token。
- **预算与耗时熔断（`maxBudgetUsd` / `maxDurationMs`）**：实时累加 `usage.costUsd`，越限后按策略执行 `pause_for_human`（推入审批箱）、`fallback_profile`（降级便宜模型收尾）或 `stop_with_best`（保留当前最佳版本停机）。

### 6.4 制度沉淀（将人工判断编译为组织规则）

每当管理者在 `Attention Inbox` 驳回或修改一条决策时，弹窗提供一个可选项：**「将这次判断沉淀为规则」**，生成 `CompiledPolicyRule` 并遵循**硬约束优先于软提示**原则：

1. **优先硬约束**：新增自动校验命令（`verify_command`）、禁用某高危工具（`disallowed_tools`）、收紧某类任务最大评审轮次（`loop_limit`）、或强制某类审查边设为隔离模式（`edge_isolation`）。
2. **其次软规则**：仅当无法用确定性逻辑表达时，才追加到对应角色模板的 `prompt_append` 中。

### 6.5 人机协同拆解 → 沉淀为 Skill → 自动拆解指派闭环

为了把“一次性的手工调度经验”直接变成“下次全自动复用的组织能力”，系统内建三段式闭环：

1. **Agent 拆解 + 人工指定指派（Assisted Mode）**：用户输入目标后，Planner 先拆解出子任务列表与任务类型（如 `architecture` / `implementation` / `review`）；用户在极简卡片或画布上亲自指定每个子任务交给谁（例如 Claude 出架构、OpenCode 写前端、ZCode 做盲审），并设好每条连线是`🔒 互相隔离`还是`📄 完成后仅交接结论`。
2. **一键编译沉淀为 Skill**：点击「沉淀为指派 Skill」，系统将当前子任务结构、`taskType → AgentProfile` 映射表、上下文共享/隔离规则以及止损阈值编译为 `DispatchSkill`，同时写入 SQLite 并导出可读可移植的 `.agent-manager/skills/<slug>.skill.md`。
3. **自动拆解与自动指派（Auto-Dispatch）**：下次输入相似目标时，系统按触发关键词匹配已有 Skill（或由用户手动选用）：
   - 若 Skill 为 **`assisted`（半自动）**：自动拆解并填好全部指派与上下文隔离策略，标出 `✨ 由技能自动指派`，由人 5 秒扫一眼即可点运行；
   - 若 Skill 为 **`auto`（全自动）**：跳过审图确认，自动拆解、自动指派并直接启动并发执行。

---

## 七、可视化 UI 信息架构（3 步极简引导 + 进阶画布）

为了避免像传统终端编排工具那样一上来把 `worktree / dispatch / mailbox / 空画布` 甩给用户，UI 采用**默认极简卡片流 + 随时切换专业画布**的渐进式设计：

### 核心交互流：3 步上手，零术语操作

1. **顶部自动体检**：首次打开自动探测本机 `claude` / `opencode` / `zcode` / `agy`（支持自定义路径），无需手改配置文件。
2. **启动台 3 步发令**：
   - **Step 1 选阵型或套用 Skill**：输入目标，选预设阵型（`🎭 双盲竞赛` / `🔀 智能拆解 + 人工指派` / `🛠️ 执行 + 独立盲审`）或一键套用已沉淀的 `DispatchSkill`；
   - **Step 2 审图与人话开关**：在「极简卡片视图」中直接改子任务、下拉选指派 Agent、点人话上下文开关（`🔒 互相隔离` / `📄 完成后仅交接结论` / `📝 交接摘要` / `📂 共享全过程`），右上角可随时切换同步联动的「专业画布视图（React Flow）」；
   - **Step 3 低打扰运行与沉淀**：可点击「✨ 沉淀为指派 Skill」固化本次分工，再点「▶ 开始执行」。

### 4 大核心页面

| 页面 | 核心职责 | 关键交互设计 |
| :--- | :--- | :--- |
| **1. 启动台（Launchpad & Canvas）** | 3 步发令、任务拆解与策略审图 | **极简卡片 <-> React Flow 专业画布**双向同步；实线标`📄 仅结论 · 汇聚解锁`，虚线带🔒标`🔒 互相隔离`。 |
| **2. 运行与审计（Runs & Inspector）** | 低打扰监控、审批与透明回执 | 顶部聚合**待拍板红点（Attention Inbox）**；支持双盲方案**并排对比**；任意节点展示**「实际注入清单 vs 隔离屏蔽清单」**。 |
| **3. 拆解指派技能库（Skills）** | 管理和复用沉淀下来的组织能力 | 查看每个 `DispatchSkill` 学到的路由表与隔离策略、一键切换`半自动 / 全自动`模式、预览 `.skill.md` 并一键套用。 |
| **4. 本机 Agent 管理（Agents）** | CLI 探测、路径配置与模型预设 | 一键检测本机 `claude` / `agy` / `opencode` / `zcode` 与内置零成本 `Mock 模拟器`，支持为未进 PATH 的 CLI 填写绝对路径。 |

---

## 八、推荐目录结构（pnpm Monorepo）

```text
agent-manger/
├── package.json
├── pnpm-workspace.yaml
├── tsconfig.base.json
├── docs/
│   └── ARCHITECTURE.md
├── packages/
│   ├── shared/                     # 领域 Schema (Zod + TS)、事件类型、策略枚举
│   │   └── src/
│   │       ├── schema/
│   │       └── index.ts
│   └── adapters/                   # 统一 AgentAdapter 与各 CLI 实现
│       └── src/
│           ├── types.ts
│           ├── windows-spawn.ts    # .ps1/.cmd 兼容、UTF-8 与进程树清理
│           ├── claude-code.ts
│           ├── antigravity-cli.ts
│           ├── opencode.ts
│           ├── zcode.ts
│           ├── generic-pty.ts
│           └── mock.ts
└── apps/
    ├── daemon/                     # 本地控制面服务 (Fastify + WS + MCP)
    │   └── src/
    │       ├── db/                 # Drizzle schema & migrations (SQLite)
    │       ├── engine/             # DAG 调度、Barrier、StopLoss、Router
    │       ├── context/            # Context Hub (推包构建 + 裁剪 + 审计)
    │       ├── mcp/                # 内置鉴权 MCP Context Server
    │       ├── workspace/          # git worktree 创建、Diff、安全回收
    │       └── server.ts
    └── web/                        # React + Vite + Tailwind + React Flow UI
        └── src/
            ├── pages/
            │   ├── CanvasPage.tsx
            │   ├── InboxPage.tsx
            │   ├── InspectorPage.tsx
            │   └── AgentsPage.tsx
            └── components/
```

---

## 九、分阶段实施路线与 Windows 本地工程避坑清单

### 分阶段实施路线

- **Phase 1（MVP 最小闭环）**
  - 搭建 pnpm Monorepo、SQLite 持久化与基础 Daemon API；
  - 实现 `Mock`、`Claude Code`、`OpenCode`、`ZCode`、`Antigravity CLI`（支持自定义路径）5 个 Adapter 的 `healthCheck` 与非交互执行；
  - 实现 `git worktree` 隔离 + DAG 调度 + **通道 A（静态 Context Packet 推）**，支持配置 `isolated` / `artifact_only` / `summary` 与 `on_all_upstream_done`；
  - 搭出 React Flow 可视化画布与简易审计台，完整跑通**「双 Agent 隔离盲写 → 汇聚对比」**闭环。
- **Phase 2（拆分 + 路由 + 止损 + MCP 拉通道）**
  - 上线 `Planner` 自动生成 DAG 草案与 `Draft Review` 审图流；
  - 上线 `Router` 两级路由与 `StopLossPolicy`（轮次/费用/严重度熔断）；
  - 上线 **通道 B（内置鉴权 MCP Server）**，支持运行中动态按阶段解锁 Peer 产物。
- **Phase 3（真值门禁 + 审批箱 + 制度沉淀）**
  - 上线 `Verification Gate`（命令行校验 + 强制隔离上游推理的独立盲审）；
  - 完善 `Attention Inbox`、`CompiledPolicyRule` 规则编译沉淀与 `xterm.js` 终端人工接管窗。

### Windows 本地工程避坑清单

1. **`.ps1` / `.cmd` Shim 启动与超长 Prompt 截断**：
   - Windows 下 npm/nvm 全局 CLI 多为 `.ps1`（如 `claude.ps1`、`opencode.ps1`）或 `.cmd`（如 `zcode.cmd`）。`cmd.exe` 有约 8191 字符命令行上限，且引号与换行极易被吞。
   - **规范**：短参数优先解析底层 `node` 入口或通过 `powershell.exe -NoProfile` / `cmd.exe /d /c` 启动；**所有长 Prompt 与 Context Brief 严禁拼进 CLI 参数，统一通过 `stdin` 管道或临时文件（`--attach` / `--file`）传入**。
2. **全链路强制 UTF-8 编码**：
   - Windows 控制台默认代码页（如 CP936）会导致中文 Prompt 或 JSON 流乱码。
   - **规范**：子进程环境变量默认注入 `PYTHONUTF8=1`、`LANG=C.UTF-8`；通过 PowerShell 包装时先设 `[Console]::InputEncoding = [Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()`。
3. **进程树完整清理（防僵尸后台进程）**：
   - 通过 `cmd` / `powershell` 拉起的 CLI 子进程，Node 仅调用 `child.kill()` 往往杀不掉孙子进程。
   - **规范**：取消或超时止损时，在 Windows 下统一调用 `taskkill /PID <pid> /T /F` 清理整棵进程树。
4. **`git worktree` 长路径与文件锁问题**：
   - 开启 `git config core.longpaths true`；使用短 ID 命名 worktree 目录（如 `.agent-manager/runs/<shortId>/wt/<nodeShortId>`）；清理 worktree 时若遇 Windows 杀毒或索引短暂占用文件句柄，做指数退避重试回收。
5. **CLI 环境目录权限差异**：
   - 实测 `opencode` 会写入 `%USERPROFILE%\.local\share\opencode\log`（无权限时会抛 `EPERM`）；Daemon 启动时应允许为每个 Profile 覆盖 `XDG_DATA_HOME` / `HOME` 等环境变量，保证各节点运行环境可预测、可隔离。
