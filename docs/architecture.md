# 系统架构

本文档说明 Coding Code 的整体分层、子包组织、单回合执行链路，以及回合状态机、异步后台任务与子智能体委派的核心设计决策。

---

## 1. 总体拓扑与设计原则

Coding Code 按三层解耦构建：

1. **核心引擎（`packages/codingcode/*`）**：以独立 Node.js 进程运行，内部拆分为 31 个单向无环依赖（DAG）的 `@codingcode/*` 子包，由 Effect `Layer` 在唯一组合根 `@codingcode/app` 中装配。
2. **客户端契约层（`packages/sdk`）**：零重运行时依赖的 TypeScript HTTP/SSE 客户端，所有帧协议与业务 DTO 直接重导出核心拥有者包类型，并在边界对 SSE 帧做结构校验。
3. **桌面交互层（`packages/desktop`）**：Electron 主进程负责拉起后端服务与工作区原生操作，React 渲染进程只通过 `@codingcode/sdk` 消费会话与流式帧。

核心遵循三条硬性架构边界：

- **Agent 循环纯粹化**：`@codingcode/agent` 只负责回合内的 ReAct 步进编排，不持有会话存储状态、不依赖 HTTP/SSE 传输层，也不直接引用任何具体工具实现包或硬编码工具名称。
- **事件转录即事实源**：会话历史以 JSONL 追加日志持久化在工作区私有数据目录下（`~/.codingcode/project/<encoded-cwd>/sessions/`）；上下文消息与前端历史视图均由转录投影与折叠生成。
- **状态机与输出流正交**：回合生命周期（互斥判活、插话槽、等待收敛、级联停止）归 `@codingcode/turn` 管理；实时流式输出归 `@codingcode/sink` 单会话队列全序投递。

---

## 2. 核心子包分层

`packages/codingcode/` 下的 31 个子包按职责分为四层（完整依赖表见 [packages/codingcode/AGENTS.md](../packages/codingcode/AGENTS.md)）：

```text
组合根与入口      app (layer.ts 装配 + cli.ts 启动) ──► http (@effect/platform 路由与 SSE)
                                │
编排与调度        subagent (角色/Worktree 子会话与回注)   scheduler (automations.yaml 热重载调度)
                                └──────────┬───────────┘
                                           ▼
核心循环          agent (手写 ReAct Loop · 系统提示词组装 · step 边界吸收)
                                           │
中层策略与通道    turn · sink · mailbox · approval · askuser · context · memory · tool · jobs
                  内置工具域包：fs · bash · web · browser · ptc · todo (与 tool/askuser/subagent/skill/memory/checkpoint 在 app 统一注册)
                                           │
基础设施与原语    session · checkpoint · sandbox · model · transcription · mcp · hook · skill · rules · infra · util
```

把全部工具域包与 `subagent` 工具统一收拢在 `app/src/layer.ts` 注册进 `ToolRegistry`，彻底消除了 `agent ↔ tool ↔ subagent` 之间的循环依赖。

---

## 3. 单回合（Turn）全链路执行流

一次用户输入从 HTTP 入站到回合终结经过以下确定性步骤：

```text
POST /api/sessions/:id/messages
  ├─ 1. 并发与插话分流：若该 sessionId 已有活跃回合，turn.submit 将输入排入 steer 槽、触发 steered 唤醒信号并返回 queued；
  │     否则进入新回合启动流程
  ├─ 2. 环境同步与会话装载：刷新项目规则缓存、重载用户钩子、同步项目 MCP 连接，创建新会话或加载既有会话状态
  ├─ 3. 出生互斥（落盘用户输入前）：turn.claim(sessionId) 原子占位；并发冲突直接抛 TURN_CONFLICT
  ├─ 4. 输入落盘与帧流启动：校验多模态能力 → 落盘用户输入及显式附带的 SKILL.md 系统事件 →
  │     sink.attach(sessionId) 挂载队列 → turn.transition(start) 投出首帧 → 派生执行 Fiber 并由 turn.arm 登记中断句柄
  ├─ 5. Step 循环（0 .. maxSteps）：
  │     ├─ a. 边界吸收：先 drain steer 用户中途输入（回显 user_input 帧并落盘），
  │     │     再（step > 0 时）drain mailbox 子智能体汇报、跨会话消息与后台任务结算通知（按 uuid 幂等吸收）
  │     ├─ b. 上下文准备：投影会话消息，超阈值自动执行微压缩（依据事件 compactable 戳记）或 LLM 摘要压缩
  │     ├─ c. 工具快照与模型流式调用：每步动态读取项目 MCP 工具并组装本步不可变的 ToolCatalog 快照（默认延迟隐藏未激活 deferLoading 工具 Schema），
  │     │     向 sink 实时投递 reasoning_delta / text_delta / tool_call 帧
  │     ├─ d. 无工具调用分支：触发 agent.turn.stop 决策钩子；若未续行，收尾前再次检查新到达的 steer 输入与 mailbox 消息，
  │     │     均为空时走 complete(done) 结束循环
  │     └─ e. 工具批执行分支：参数校验 → 解析 SandboxPolicy（必要时走沙箱提权确认并在回合内留存已获批路径）→ 六阶段审批链 →
  │           顶层主会话存在获批工具时按需创建本轮 Shadow Git 基线 → 按 concurrencySafe 波次执行（todo_write / ask_user 自抛独立交互帧）→
  │           物化多模态返回块、戳记 compactable / includeInMemory 落盘 tool_result 并投帧
  └─ 6. 幂等收尾：turn.transition(complete | interrupt | fail) 统一经 settle 投出 end 帧、
        唤醒等待方、回收已终结子会话条目，后台按需异步刷新长期记忆
```

---

## 4. 回合状态机与全序帧流

### 4.1 状态轴与原因轴分离

`@codingcode/turn` 将回合状态拆成两个正交维度：

- **状态轴（`TurnState`）**：`'running' | 'complete' | 'interrupt' | 'error'`。并发互斥判定、`wait_agent` 存活检查与子会话清理**只看状态轴**——只有 `running` 代表活跃，终态记录允许被该会话的下一回合覆盖。
- **原因轴（`EndReason`）**：`done`、`maxSteps`、`aborted` 或携带 `FrameError` 的 `error`。只挂在终态上，供客户端展示与诊断读取，不污染判活逻辑。

此外，活跃回合记录维护 `steered` 信号：当用户通过 `submit` 提交中途插话时立即唤醒阻塞在 `waitForSteer(sessionId)` 上的 `wait_agent` 或 `job_output(wait=true)` 工具调用，使回合尽快进入下一 step 边界吸收新指令。

所有相位变更都经过唯一入口 `transition(sessionId, command)`：

| 命令 | 状态轴结果 | 投递的 `transition` 帧 |
|---|---|---|
| `start` | 保持 `running` | `to: 'start'`（携带 `turnId`） |
| `running` | 保持 `running` | `to: 'executing'`（可附模型 `usage` 元数据） |
| `compressing` | 保持 `running` | `to: 'compress'` |
| `complete` | `→ complete` | `to: 'end'`（`reason: 'done' \| 'maxSteps'`） |
| `interrupt` | `→ interrupt` | `to: 'end'`（`reason: 'aborted'`） |
| `fail` | `→ error` | `to: 'end'`（`reason: 'error'`，附 `error`） |

三种终态命令共用幂等的 `settle()`：仅当记录处于 `running` 时执行状态写入、投递 `end` 帧、触发 `ended` 信号并清理本回合下已结束的子条目，保证取消竞态与异常收尾绝不重复发帧。

### 4.2 `EventSink` 单队列全序协议

同一会话运行期间，Agent 主循环、状态机、审批挂起（`approval_request`）、任务清单更新（`todo_event`）、用户提问与结算（`ask_user` / `ask_user_answered`）及子智能体生命周期通知（`subagent_event`）全部向 `EventSink` 中该 `sessionId` 的同一个有序队列 `emit`。

- **帧体三族（`FrameBody`）**：`transition`（回合相位迁移）、`event`（流式增量、工具调用/结果、交互挂起与自抛状态帧、中途输入回显）、`fatal`（致命错误）。
- **封套盖戳（`Envelope`）**：HTTP 层搬帧器从队列消费 `FrameBody`，由 `FrameAssembler` 统一打上单调递增 `seq`、`sessionId` 与当前 `turnId` 后经 SSE 推送，直到捕获 `to: 'end'` 帧时自动 `detach`。

---

## 5. 子智能体委派、后台任务与 Mailbox 机制

子智能体复用同一套 `AgentService.runTurn` 独立子会话，并与 `@codingcode/jobs` 后台命令任务共用同一条持久化唤醒通道。

### 5.1 角色裁剪、Worktree 隔离与批量派发

1. 父会话调用 `spawn_agent` 或 `spawn_agents_batch` 时，先经过 `agent.subagent.spawn.before` 决策钩子与并发闸检查（`runningChildren(parent) < subagent.maxBackground`，默认 `4`）。
2. `explorer` 与 `reviewer` 角色自动裁剪为只读工具白名单并锁定 `read-only + 禁网` 沙箱；`worker` 角色在指定 `isolation: 'worktree'` 时自动在会话数据目录下创建分离 HEAD 的 Git 工作树，终态若无任何改动自动清理，若有修改或提交则保留路径并在汇报中返回。
3. 后台消费协程累加子会话输出，超过 `4000` token 预算时将全文归档至同目录 `.final-report.md` 并在回注正文中附带路径。

### 5.2 后台命令任务（`@codingcode/jobs`）

`execute_command` 显式指定 `run_in_background: true` 或前台等待达到 `timeout_ms` 时，进程不会被盲目杀死，而是移交 `JobRegistryService` 托管：运行期保留最近 `256 KB` UTF-8 环形缓冲（超限异步落盘溢出日志），支持按游标增量读取（`job_output`），结算后收缩至 `16 KB` 并自动投递结算事件。

### 5.3 “先落转录盘、再入 Mailbox”不变量

子智能体终态汇报（`subagent_result`）、跨会话消息（`send_message`）与后台任务结算通知（`job_settlement`）统一遵守两步提交顺序：

1. **先写目标转录**：调用 `session.appendEvent` 将带唯一 `uuid` 的事件追加进收件会话的 JSONL 转录文件。
2. **再入内存邮箱**：调用 `mailbox.offer` 放入收件会话队列，并（针对子会话终态）调用 `turn.markDelivered(childSessionId)`。

**设计理由**：先落盘后入队在最坏崩溃情况下只丢进程内通知，下一回合从磁盘重建上下文时仍能完整读回，而本回合已吸收的事件通过 `uuid` 去重避免重复注入。`wait_agent` 支持同时等待多个子会话（`all` 或 `any` 收敛），并依次确认 `ended` 与 `delivered` 信号。

### 5.4 扁平谱系存储与沙箱继承

- **扁平转录目录**：无论子智能体嵌套多少层，`SessionLineage.parentChain` 末位始终记录顶层主会话 ID，所有后代转录统一存放在 `sessions/<rootSessionId>/subagents/<childSessionId>.jsonl`。
- **权限与沙箱边界**：子会话执行时的沙箱策略受父会话 `SandboxPolicy` 约束，模式等级严禁高于父会话（`MODE_RANK[child] <= MODE_RANK[parent]`）；父会话删除或收到停止子智能体请求时，通过 `turn.stopChildren(parentSessionId)` 级联中断所有活跃子会话。
