# 会话、压缩、检查点、记忆与定时任务

本文档介绍会话与多模态输入、两层上下文自动压缩、Shadow Git 检查点与回滚、跨会话长期记忆以及 Cron 定时自动化任务。

---

## 1. 会话转录、中途插话与分支

- **JSONL 追加转录**：每个工作区的会话独立存放在 `~/.codingcode/project/<encoded-cwd>/sessions/<sessionId>.jsonl`；图片、音频与 PDF 附件经魔数嗅探与体积校验（上限 `MAX_MEDIA_BYTES`）后存入同级 `assets/`（仅模型声明支持 `vision` / `audio` 能力时允许发送对应媒体）。
- **中途插话（Steer）**：当某一会话正在执行回合时再次提交输入，消息不会报错丢弃，而是排入该会话的 steer 槽（接口返回 `kind: 'queued'`），在当前回合下一个 step 边界优先于子智能体邮箱被吸收进上下文。
- **历史分叉（Session Fork）**：可通过桌面端或 SDK `clients.sessions.forkSession({ sessionId, cwd, atTurnId })`（对应 `POST /api/sessions/:id/fork`）复制截至指定轮次的转录，派生一条独立演进的新会话。

---

## 2. 两层上下文压缩

为避免长会话撑爆模型上下文窗口，`@codingcode/context` 按两级阈值自动压缩历史事件（压缩动作本身作为事件追加进 JSONL，不破坏原始历史可追溯性）：

### 2.1 第一层：微压缩（Micro Compact）

- **触发条件**：估算 Prompt Token 超过模型上下文窗口的 **25%**。
- **行为**：扫描非最近轮次（`< currentTurnId - 1`）中长度超过 `120` 字符的可压缩工具输出（文件读写、搜索、命令执行、网页抓取/搜索、任务清单读写），写入 `compact` 事件裁剪中间冗长输出。

### 2.2 第二层：LLM 摘要压缩（LLM Compaction）

- **触发条件**：估算 Prompt Token 超过上限阈值的 **85%**，或用户手动触发。
- **行为**：保留最近 `1` 个完整轮次不动，将其前尚未摘要的事件交由压缩模型（`context.compactionModel`，留空回退当前会话模型）生成覆盖意图、关键技术概念、涉及文件、错误修复、决策理由与待办事项的 10 节结构化增量 `summary` 事件；单次自动压缩最多连续收敛 `3` 轮。
- **手动触发**：不受阈值限制直接生成摘要，可通过桌面端操作、HTTP `POST /api/sessions/:id/compact` 或 SDK `clients.agent.compact({ sessionId, cwd })` 调用。

---

## 3. Shadow Git 检查点与回滚

`@codingcode/checkpoint` 使用独立于项目 `.git` 的 **Shadow Git**（通过分离 `--git-dir` 与 `--work-tree`）在每轮记录工作区快照，完全不污染用户的 Git 分支、暂存区与提交历史。

- **保护边界**：自动忽略 `node_modules/`、`dist/`、`build/`、`.venv/`、`.env*`、`*.log` 等目录与敏感文件；跟踪体积上限为 `1024 MB`。
- **查看变更与文件级回退**：
  - 查看最新或指定轮次 Diff：`clients.sessions.getCheckpointDiff({ sessionId, cwd, turnId })`
  - 按文件回退或撤销回退：`revertCheckpointFiles` / `undoRollback`
- **按轮次精确回滚（支持三种粒度）**：
  1. 先调 `previewRollbackDiff({ sessionId, cwd, throughTurnId })` 预览受影响轮次与完整 Diff；
  2. 按需选择：**仅回退上下文**（`rollbackContext`，写入 `rollback` 转录事件折叠历史）、**仅回退代码**（`revertCheckpointFiles` 传入空 `files: []` 与目标 `turnId`，对应 `POST /api/sessions/:id/checkpoints/:turnId/revert-files`）或 **代码与上下文同步回滚**（`rollbackBothToTurn`）。

---

## 4. 长期记忆（`memory.md`）

在 `~/.codingcode/config.yaml` 中将 `memory.enabled` 设为 `true`（或通过设置面板开启）即可启用项目级跨会话长期记忆：

- **存储位置**：`<project>/.codingcode/memory.md`（普通 Markdown 文件，无特殊隐藏格式，可直接手动编辑）。
- **注入机制**：新回合组装系统提示词时读取全文，按 `memory.promptMaxBytes`（默认 `8192` 字节）截断后注入 `## Long-term Memory`。
- **自动提取与防覆盖保护**：会话收尾时，提取模型结合本轮对话与现有 `memory.md` 输出完整的新版记忆并以临时文件原子替换落盘（文件硬上限 `16 KB`，超限按 `### ` 小节裁剪）；若提取期间检测到用户手动修改了磁盘上的 `memory.md`，自动放弃本次覆写以保护人工编辑。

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

可通过桌面端自动化面板或 `@codingcode/sdk` 的 `clients.automations`（`listAutomations` / `createAutomation` / `updateAutomation` / `deleteAutomation` / `runAutomationOnce`）管理与立即试跑。
