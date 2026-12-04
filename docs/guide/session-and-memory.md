# 会话、压缩、检查点、记忆与定时任务

本文档介绍会话与多模态输入/输出、两层上下文自动压缩、Shadow Git 检查点与回滚、跨会话长期记忆以及 Cron 定时自动化任务。

---

## 1. 会话转录、任务进度、中途插话与分支

- **JSONL 追加转录与多模态资产**：每个工作区的会话独立存放在 `~/.codingcode/project/<encoded-cwd>/sessions/<sessionId>.jsonl`；用户输入附件与多模态工具产物（如 `view_image`、`browser_screenshot`、MCP 图像/资源）经魔数嗅探与体积校验后落盘存入同级 `assets/`，仅在模型声明支持对应 `vision` / `audio` 能力时发送给模型。
- **会话任务进度持久化**：`todo_write` 更新的任务清单除通过 `todo_event` 实时推送客户端外，同步持久化至 `sessions/<sessionId>.todo.json`，可通过 `GET /api/sessions/:id/todos`（SDK `clients.sessions.getSessionTodos`）在重载会话时恢复。
- **中途插话（Steer）**：当某一会话正在执行回合时再次提交输入，消息排入该会话的 steer 槽（接口返回 `kind: 'queued'`）；若当前正在阻塞执行 `wait_agent` 或 `job_output(wait=true)`，会立即唤醒早退，并在下一个 step 边界优先于子智能体与后台任务邮箱被吸收进上下文。
- **历史分叉（Session Fork）**：可通过桌面端或 SDK `clients.sessions.forkSession({ sessionId, cwd, atTurnId })`（对应 `POST /api/sessions/:id/fork`）复制截至指定轮次的转录，派生一条独立演进的新会话。

---

## 2. 两层上下文压缩

为避免长会话撑爆模型上下文窗口，`@codingcode/context` 按两级阈值自动压缩历史事件（压缩动作本身作为事件追加进 JSONL，不破坏原始历史可追溯性）：

### 2.1 第一层：微压缩（Micro Compact）

- **触发条件**：估算 Prompt Token 超过模型上下文窗口的 **25%**。
- **行为**：扫描非最近轮次（`< currentTurnId - 1`）中带有 `compactable: true` 元数据印记且长度超过 `120` 字符的工具结果事件（如文件读取、目录列举、代码/文件检索、命令与后台任务输出、网页抓取/搜索、浏览器快照、PTC 脚本与检查点 Diff 等），写入 `compact` 事件裁剪中间冗长输出，同时保留补丁修改与关键决策结果不丢失。

### 2.2 第二层：LLM 摘要压缩（LLM Compaction）

- **触发条件**：估算 Prompt Token 超过上限阈值的 **85%**，或用户手动触发。
- **行为**：保留最近 `1` 个完整轮次不动，将其前尚未摘要的事件交由压缩模型（`context.compactionModel`，留空回退当前会话模型）生成覆盖意图、关键技术概念、涉及文件、错误修复、决策理由与待办事项的 10 节结构化增量 `summary` 事件；单次自动压缩最多连续收敛 `3` 轮。
- **手动触发**：不受阈值限制直接生成摘要，可通过桌面端操作、HTTP `POST /api/sessions/:id/compact` 或 SDK `clients.agent.compact({ sessionId, cwd })` 调用。

---

## 3. Shadow Git 检查点与回滚

`@codingcode/checkpoint` 使用独立于项目 `.git` 的 **Shadow Git**（通过分离 `--git-dir` 与 `--work-tree`）在每轮记录工作区快照，完全不污染用户的 Git 分支、暂存区与提交历史。

- **保护边界**：自动忽略 `node_modules/`、`dist/`、`build/`、`.venv/`、`.env*`、`*.log` 等目录与敏感文件；跟踪体积上限为 `1024 MB`。
- **模型侧与客户端侧查看变更**：
  - 模型可在会话内直接调用 `workspace_diff` 工具自查当前或指定轮次的未提交变更摘要与补丁；
  - 客户端可通过 `clients.sessions.getCheckpointDiff({ sessionId, cwd, turnId })` 查看 Diff，并通过 `revertCheckpointFiles` / `undoRollback` 执行文件级回退或撤销回退。
- **按轮次精确回滚（支持三种粒度）**：
  1. 先调 `previewRollbackDiff({ sessionId, cwd, throughTurnId })` 预览受影响轮次与完整 Diff；
  2. 按需选择：**仅回退上下文**（`rollbackContext`，写入 `rollback` 转录事件折叠历史）、**仅回退代码**（`revertCheckpointFiles` 传入空 `files: []` 与目标 `turnId`，对应 `POST /api/sessions/:id/checkpoints/:turnId/revert-files`）或 **代码与上下文同步回滚**（`rollbackBothToTurn`）。

---

## 4. 长期记忆（`memory.md`）

项目级长期记忆存放在 `<project>/.codingcode/memory.md`（普通 Markdown 文件，无特殊隐藏格式，可直接手动编辑）：

- **会话内主动读写**：无论自动提取是否开启，模型均可在对话中按用户要求调用 `memory_read` 与 `memory_write` 工具读取或原子更新 `.codingcode/memory.md`（上限 `16 KB`）。
- **系统提示词自动注入**：在 `~/.codingcode/config.yaml` 中将 `memory.enabled` 设为 `true`（或通过设置面板开启）后，新回合组装系统提示词时自动读取全文，按 `memory.promptMaxBytes`（默认 `8192` 字节）截断后注入 `## Long-term Memory`。
- **会话结束自动提取与防覆盖保护**：启用 `memory.enabled` 时，会话收尾阶段仅筛选携带 `includeInMemory: true` 的高价值工具记录与对话内容交由提取模型合并更新，并以临时文件原子替换落盘（超 `16 KB` 按 `### ` 小节裁剪）；若提取期间检测到用户手动修改了磁盘上的 `memory.md`，自动放弃本次覆写以保护人工编辑。

---

## 5. 定时自动化（Automations）

`@codingcode/scheduler` 支持按 Cron 表达式在后台定时唤醒独立 Agent 会话执行巡检、汇总或维护任务，配置持久化在 `~/.codingcode/automations.yaml`。

| 字段 | 说明 |
|---|---|
| `name` | 任务名称 |
| `description` | 触发时发给 Agent 的任务提示词 |
| `cron` | 标准 Cron 表达式 |
| `timezone` | 时区（如 `'Asia/Shanghai'`） |
| `sandbox` | 受限沙箱等级，**仅允许** `'read-only'` 或 `'workspace-write'` |
| `projectCwd` | 目标工作区绝对路径 |
| `runOnce` | 是否定时触发单次执行后自动从配置中移除 |
| `enabled` | 启用开关 |

- **文件监听热重载与技能驱动管理**：调度器对 `~/.codingcode/automations.yaml` 建立带防抖的 `fs.watch` 监听，外部编辑落盘后自动重新对账并重排 Cron 计划；用户在对话中要求创建或调整定时任务时，Agent 可通过内置 `automation` 技能配合 `read_file` / `apply_patch` 直接编辑该配置文件立即生效。
- **面板与 SDK 接口**：也可通过桌面端自动化面板或 `@codingcode/sdk` 的 `clients.automations`（`listAutomations` / `createAutomation` / `updateAutomation` / `deleteAutomation` / `runAutomationOnce`）管理与立即试跑。
