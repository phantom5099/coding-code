# AGENTS.md — packages/codingcode（核心引擎子包群）

> 覆盖 `packages/codingcode/*` 全部 `@codingcode/*` 子包与 `packages/codingcode/test/` 集成测试宿主（`@codingcode/core`）。
> 上位规则见根 [AGENTS.md](../../AGENTS.md)，系统级数据流见 [docs/architecture.md](../../docs/architecture.md)。

---

## 1. 包结构与代码约定

- **源码直连无中间构建**：`packages/codingcode/<pkg>` 各自是独立 workspace 包 `@codingcode/<pkg>`，`package.json` 的 `exports` 直接指向 `./src/index.ts`（确需对外暴露纯常量/媒体原语或测试 mock 物理入口时才增加显式子路径导出）；仅 `@codingcode/app` 提供 `bundle` 脚本为桌面端打包单文件后端产物。
- **导入与导出边界**：跨包一律使用包名（如 `@codingcode/session`），包内相对导入保留 `.js` 后缀；`src/index.ts` 只做公共 API re-export，仅供包内使用的符号不进 `index.ts`。
- **类型跟拥有者走**：每份领域实体、状态与错误码有且只有一个拥有者包；跨包引用一律 `import type` 指向拥有者包，禁止在其他包复制同义定义。
- **Effect 装配纪律**：跨包协作通过 Effect `Context.Tag` 端口契约声明依赖，具体实现由各包的 `*Layer` 提供，最终只在组合根 `@codingcode/app`（`app/src/layer.ts`）做全量装配。
- **测试位置**：跨包与核心模块测试集中于 `packages/codingcode/test/`（通过宿主 `packages/codingcode/package.json` 解析全部 workspace 依赖）；遵循根 `AGENTS.md` §7 测试规则。

---

## 2. 子包分层与无环依赖（DAG）

子包之间严格保持单向无环依赖（底向上）：

```text
第 0 层（零内部依赖原语）
  util

第 1 层（基础设施、模型、存储与邮箱）
  infra / rules / skill ← util
  sandbox ← util + @codingcode/process-sandbox
  hook / mcp / model / transcription ← util + infra
  session ← util + model
  checkpoint ← util + session
  mailbox ← session

第 2 层（帧流、回合状态机、上下文与工具系统）
  tool ← util + sandbox + hook + model + mcp + session
  todo ← util + tool（工具定义契约）
  sink ← util + tool + todo + model + session
  turn ← util + model + sink
  askuser ← util + sink + tool
  approval ← util + sink + hook + sandbox + session + tool
  memory ← util + infra + model + session
  context ← util + infra + model + session + turn
  fs / bash / web ← util + sandbox + tool（web 另依赖 infra）

第 3 层（核心编排与外围入口）
  agent ← 第 0–2 层端口契约（不依赖 fs/bash/web/askuser/subagent/scheduler/http）
  subagent ← agent + session + mailbox + sink + turn + hook + context + tool + model + sandbox + infra + util
  scheduler ← agent + model + infra + sandbox + util
  http ← agent + subagent + scheduler + approval + askuser + session + context + checkpoint + turn + sink + mailbox + transcription + ...
  app ← 全部子包（唯一组合根：app/src/layer.ts + 进程入口 app/src/cli.ts）
```

新增跨包依赖前必须确认不引入环；若出现双向依赖冲动，把共享纯值/枚举下沉到归属包，或通过端口服务在 `app/src/layer.ts` 反向注入（参考叶子工具包与 `subagent` 在 `app/src/layer.ts` 的注册方式）。

---

## 3. 子包职责速查

| 子包 | 职责 |
|---|---|
| `util` | 错误类型 `AgentError`、`Result`、路径归一化与 `projectDataDir`、媒体嗅探与 `MAX_MEDIA_BYTES`、`PermissionMode` / `ApprovalAction` 枚举 |
| `infra` | `~/.codingcode/config.yaml` 读写合并、作用域 YAML 命名列表存取、pino 日志封装 |
| `sandbox` | `SandboxPolicy` 解析、工作区路径边界校验、网络白名单校验、跨平台进程沙箱提供者适配 |
| `rules` | `~/.codingcode/rules.md`（全局）与项目根 `./AGENTS.md` 装载合并 |
| `skill` | `~/.codingcode/skills/` 与 `.codingcode/skills/` 下 `SKILL.md` 元数据发现与加载 |
| `model` | `config/models.json` 模型目录解析、能力判定（vision/audio/reasoning）、Vercel AI SDK 多厂商流式调用 |
| `transcription` | 可插拔语音转写服务端口（`TranscriptionService`）与多厂商云端转写实现（OpenAI `/audio/transcriptions` 兼容、DeepSeek `/v1/tools/asr`、小米 MiMo ASR） |
| `hook` | 12 个钩子点的全局/项目 YAML 合并与子进程 observer / decision 执行 |
| `mcp` | 全局/项目 `mcp.yaml` 解析（含 `${VAR}` 展开）、stdio / StreamableHTTP 连接池与工具映射 |
| `session` | 会话元数据、JSONL 追加转录、多模态资产落盘、父子会话谱系定位与历史回放折叠 |
| `checkpoint` | Shadow Git 独立仓库变更跟踪、按轮次 Diff 预览与代码回滚 |
| `mailbox` | 按 `sessionId` 分区的进程内消息队列，承载子智能体终态与跨会话消息的本回合唤醒 |
| `sink` | 会话级有序出站帧队列（`attach` / `detach` / `emit`），定义 `FrameBody` 三族协议 |
| `turn` | 单会话互斥登记（`claim`）、状态/原因双轴状态机、steer 输入槽（`submit`/`drain`）、子会话等待与级联停止 |
| `tool` | `defineTool` 契约、Zod 参数校验、并发安全分组批执行器与 MCP 工具动态并入 |
| `fs` / `bash` / `web` | 内置文件读写搜索（ripgrep/glob）、Shell 命令执行、网页抓取与搜索工具实现 |
| `todo` / `askuser` | 会话级任务清单读写工具（`todo_write`/`todo_read`）、向用户结构化提问并挂起等待工具（`ask_user`） |
| `approval` | 审批决策链（危险操作硬拦截 → 规则引擎 → 权限模式 → `tool.approval.pre` 钩子 → 用户异步确认 → 审计钩子）与沙箱提权确认 |
| `memory` | `.codingcode/memory.md` 加载注入与会话结束时的原子重写提取 |
| `context` | JSONL 事件流到模型消息的投影，以及微压缩（截断旧工具输出）与 LLM 摘要压缩 |
| `agent` | 手写 ReAct 循环、系统提示词组装、step 边界 steer/mailbox 吸收、停止钩子续行 |
| `subagent` | 子智能体后台派发（`spawn_agent`）、等待（`wait_agent`）、恢复（`resume_agent`）、通信（`send_message`）、中断与列表工具及终态回注 |
| `scheduler` | `~/.codingcode/automations.yaml` 持久化与 Cron 定时自动会话触发 |
| `http` | `@effect/platform` 路由、SSE 帧封套（`Envelope`/`Frame`）编码与保活、错误状态码映射 |
| `app` | `layer.ts` 全量 Effect Layer 装配、`cli.ts` 动态端口 HTTP 服务启动入口、后端单文件打包脚本 |

---

## 4. 快速定位（我要改 X —— 去哪里）

| 你想做什么 | 去哪里 |
|---|---|
| 改 ReAct 主循环、step 边界吸收或系统提示词 | `agent/src/agent.ts`、`agent/src/prompt.ts` |
| 新增或修改内置工具 | 对应域包（`fs` / `bash` / `web` / `todo` / `askuser` / `subagent`）定义工具，若新增工具集则在 `app/src/layer.ts` 并入 `makeToolRegistryLayer` |
| 改审批顺序、危险命令识别或用户确认挂起 | `approval/src/approval.ts`、`approval/src/rule-engine.ts`、`bash/src/exec.ts`（危险标记） |
| 改沙箱模式推导、目录越界或网络白名单 | `sandbox/src/policy.ts`、`sandbox/src/file-boundary.ts`、`sandbox/src/network.ts` |
| 改回合状态转移、并发冲突或 steer 入队 | `turn/src/registry.ts` |
| 改 SSE 出站帧结构 | `sink/src/types.ts`（帧体）+ `http/src/frame-io.ts`（封套），并同步检查 `packages/sdk/src/decode.ts` |
| 改子智能体派发、并发上限或结果回注格式 | `subagent/src/registry.ts`、`subagent/src/tools/` |
| 改上下文预算、微压缩或 LLM 摘要压缩 | `context/src/context.ts` |
| 改会话 JSONL 事件格式或历史折叠 | `session/src/`（注意同步 `@codingcode/sdk` 的类型重导出与桌面端渲染） |
| 改 `config.yaml` 配置字段与默认值 | `infra/src/config.ts` |
| 改模型清单或供应商适配 | `config/models.json`、`model/src/` |
| 改语音转写契约或转写提供方适配 | `transcription/src/`、`infra/src/config.ts` |
| 改 HTTP 路由或请求处理 | `http/src/app.ts`、`http/src/routes/*.ts` |
| 改全量依赖装配或服务启动流程 | `app/src/layer.ts`、`app/src/cli.ts` |

---

## 5. 跨包硬不变量（改代码前必须确认未破坏）

1. **Agent 核心零协议与零工具实现耦合**：`@codingcode/agent` 不持有会话存储实现、不感知 HTTP/SSE（严禁依赖 `http`），也不直接 import 任何具体工具包（`fs` / `bash` / `web` / `askuser` / `subagent`）；工具只在 `app/src/layer.ts` 统一注册进 `ToolRegistry`。
2. **`claim` 先于一切副作用，`settle` 幂等唯一收尾**：`turn.claim(sessionId, ...)` 必须在写转录、建检查点之前执行，并发冲突直接拒绝；任何正常、中断、超步数或异常退出路径都必须收敛到幂等的 `settle`，确保 `wait` 与子会话回收不挂死。
3. **`sink.attach` 先于 `turn.transition(start)`**：同一会话的所有模块（回合、审批、`ask_user`、子智能体、状态机）往同一个 `EventSink` 队列投帧以保证严格全序；挂载队列必须在发出 `start` 帧之前完成，否则出生帧丢失。
4. **跨会话投递“先落转录盘、后入 Mailbox”**：`subagent_result` 与 `send_message` 必须先 `session.appendEvent` 写入目标会话转录文件，再 `mailbox.offer` 唤醒；顺序颠倒会在崩溃窗口丢失事实，且跨回合吸收依赖事件 `uuid` 幂等去重。
5. **子智能体转录扁平归属顶层主会话**：多层嵌套委派时，所有后代子会话的转录一律按 `parentChain` 末位（顶层根会话）存放在 `sessions/<rootSessionId>/subagents/<childSessionId>.jsonl`，禁止逐层目录嵌套；沙箱模式不得超越父会话的 `SandboxMode` 等级。
6. **端口由操作系统原子分配**：`cli.ts` 固定监听端口 `0`，就绪后向 stdout 打印 `CODINGCODE_SERVER_READY:<port>` 供桌面端或调用方读取，禁止硬编码监听端口。
