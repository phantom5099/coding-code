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

31 个子包之间严格保持单向无环依赖（底向上）：

```text
第 0 层（零内部依赖原语）
  util

第 1 层（基础设施、模型、存储与邮箱）
  infra / rules ← util
  sandbox ← util + @codingcode/process-sandbox
  hook / mcp / model / transcription ← util + infra
  session ← util + model
  mailbox ← session

第 2 层（帧流、回合状态机、上下文与工具域包）
  tool ← util + sandbox + hook + model + mcp + session
  sink ← util + tool + model + session
  turn ← util + model + sink
  todo ← util + sink + session + tool
  askuser ← util + sink + tool
  skill ← util + tool
  checkpoint ← util + session + tool
  memory ← util + infra + model + session + tool
  approval ← util + sink + hook + sandbox + session + tool
  context ← util + infra + model + session + turn
  jobs ← util + sandbox + session + mailbox + turn + tool
  fs ← util + model + sandbox + tool
  bash ← util + sandbox + tool + jobs
  web ← util + infra + sandbox + tool
  browser ← util + sandbox + model + tool
  ptc ← util + sandbox + tool + fs

第 3 层（核心编排与外围入口）
  agent ← 第 0–2 层端口契约（不依赖 fs/bash/jobs/web/browser/ptc/todo/askuser/subagent/scheduler/http）
  subagent ← agent + session + mailbox + sink + turn + hook + context + tool + model + sandbox + infra + util
  scheduler ← agent + model + infra + sandbox + util
  http ← agent + subagent + scheduler + approval + askuser + todo + session + context + checkpoint + turn + sink + mailbox + transcription + ...
  app ← 全部子包（唯一组合根：app/src/layer.ts + 进程入口 app/src/cli.ts）
```

新增跨包依赖前必须确认不引入环；若出现双向依赖冲动，把共享纯值/枚举下沉到归属包，或通过端口服务在 `app/src/layer.ts` 反向注入（参考各叶子工具包与 `subagent` 在 `app/src/layer.ts` 的注册方式）。

---

## 3. 子包职责速查

| 子包 | 职责 |
|---|---|
| `util` | 错误类型 `AgentError`、`Result`、路径归一化与 `projectDataDir`、媒体嗅探与 `ToolReturnValue` 多模态原语、`PermissionMode` / `ApprovalAction` / `TodoItem` |
| `infra` | `~/.codingcode/config.yaml` 读写合并、作用域 YAML 命名列表存取、pino 日志封装 |
| `sandbox` | `SandboxPolicy` 解析（默认 `workspace-write` 基线与按需提权）、工作区/额外授权目录边界校验、网络白名单校验、进程沙箱提供者适配 |
| `rules` | `~/.codingcode/rules.md`（全局）与项目根 `./AGENTS.md` 装载合并 |
| `skill` | 全局/项目 `SKILL.md` 发现、内置 `automation` 技能渲染及 `use_skill` 按需加载工具 |
| `model` | `config/models.json` 模型目录解析、能力判定（vision/audio/reasoning）、Vercel AI SDK 多厂商流式与多模态工具结果适配 |
| `transcription` | 可插拔语音转写服务端口（`TranscriptionService`）与多厂商云端转写实现（OpenAI `/audio/transcriptions` 兼容、DeepSeek `/v1/tools/asr`、小米 MiMo ASR） |
| `hook` | 12 个钩子点的全局/项目 YAML 合并与子进程 observer / decision 执行 |
| `mcp` | 全局/项目 `mcp.yaml` 原始存取与运行时 `${VAR}` 展开、配置指纹热重连、单服务探活诊断（`activateServer`）、stdio / StreamableHTTP 连接池与多模态工具/Resources 映射 |
| `session` | 会话元数据、JSONL 追加转录（含工具结果多模态 `parts` 与压缩/记忆资格戳记）、媒体资产落盘、父子会话谱系定位与历史回放折叠 |
| `checkpoint` | Shadow Git 独立仓库变更跟踪、按轮次 Diff 预览、代码回滚与 `workspace_diff` 工具 |
| `mailbox` | 按 `sessionId` 分区的进程内消息队列，承载子智能体终态、跨会话消息与后台任务结算（`job_settlement`）的唤醒 |
| `sink` | 会话级有序出站帧队列（`attach` / `detach` / `emit`），定义 `FrameBody` 三族协议（含 `todo_event` 与 `ask_user_answered`） |
| `turn` | 单会话互斥登记（`claim`）、状态/原因双轴状态机、steer 输入槽（`submit`/`drain`/`waitForSteer`）、子会话等待与级联停止 |
| `tool` | `defineTool` 契约、Strict JSON Schema 闭合归一化、`deferLoading` 与 `tool_search` 延迟激活、项目级 MCP 动态管理工具（`manage_mcp`）、MCP 资源工具及波次并发批执行器 |
| `fs` | 文件与检索工具：`read_file`、`list_dir`、`view_image`、V4A 原子补丁 `apply_patch`、`search_code`、`search_files` 及会话级 SHA-256 `FileObservationService` |
| `bash` | Shell 命令执行（`execute_command`）：对接进程沙箱、`require_escalated` 显式提权、前台超时转后台 Job 与拒绝签名提示 |
| `jobs` | 后台任务注册表：双阈值 UTF-8 环形缓冲、游标增量读取、Steer 早退、终态落盘入箱及 `job_output` / `job_list` / `job_kill` 工具 |
| `web` | 网页抓取与搜索：`fetch_url`（Readability + Turndown GFM 提纯与 SSRF 防护）与多源路由 `web_search` |
| `browser` | 基于 `playwright-core` 的延迟加载无头浏览器会话与 `browser_navigate` / `browser_snapshot` / `browser_act` / `browser_screenshot` 工具 |
| `ptc` | 受限 `read-only + 禁网` 进程沙箱内的 TS/JS 脚本编排工具（`execute_script`，经 `stdio` RPC 桥接只读检索工具） |
| `todo` / `askuser` | 会话 `todo.json` 持久化任务清单工具（`todo_write`/`todo_read`，自抛 `todo_event` 帧）、用户提问挂起等待工具（`ask_user`，自抛 `ask_user_answered` 帧） |
| `approval` | 审批决策链（硬性高危拦截 → 规则引擎 → 权限模式 → `tool.approval.pre` 钩子 → 用户异步确认 → 审计钩子）与沙箱提权确认 |
| `memory` | `.codingcode/memory.md` 加载注入、会话结束原子提取及 `memory_read` / `memory_write` 工具 |
| `context` | JSONL 事件流到模型消息的投影，以及基于事件 `compactable` 戳记的微压缩与 LLM 摘要压缩 |
| `agent` | 手写 ReAct 循环、系统提示词组装、step 边界与收尾前 steer/mailbox 吸收、回合内提权目录留存、停止钩子续行 |
| `subagent` | 子智能体角色裁剪（`explorer`/`worker`/`reviewer`）、Git `worktree` 隔离、批量派发（`spawn_agents_batch`）、多项等待（`wait_agent`）、恢复、通信与超长报告归档 |
| `scheduler` | `~/.codingcode/automations.yaml` 持久化、`fs.watch` 防抖热重载同步与 Cron 定时自动会话触发 |
| `http` | `@effect/platform` 路由、SSE 帧封套（`Envelope`/`Frame`）编码与保活、错误状态码映射 |
| `app` | `layer.ts` 全量 Effect Layer 装配、`cli.ts` 动态端口 HTTP 服务启动入口、后端单文件打包脚本 |

---

## 4. 快速定位（我要改 X —— 去哪里）

| 你想做什么 | 去哪里 |
|---|---|
| 改 ReAct 主循环、step 边界吸收或系统提示词 | `agent/src/agent.ts`、`agent/src/prompt.ts` |
| 新增或修改内置工具 | 对应域包（`tool` / `fs` / `bash` / `jobs` / `web` / `browser` / `ptc` / `todo` / `askuser` / `subagent` / `skill` / `memory` / `checkpoint`）定义工具，并在 `app/src/layer.ts` 并入 `makeToolRegistryLayer` |
| 改审批顺序、高危拦截或沙箱提权确认 | `approval/src/approval.ts`、`approval/src/rule-engine.ts`、`bash/src/exec.ts` |
| 改沙箱模式推导、目录越界或网络白名单 | `sandbox/src/policy.ts`、`sandbox/src/file-boundary.ts`、`sandbox/src/network.ts` |
| 改后台任务环形缓冲、游标读取或结算通知 | `jobs/src/ring-buffer.ts`、`jobs/src/jobs.ts`、`jobs/src/tools.ts` |
| 改回合状态转移、并发冲突或 steer 唤醒 | `turn/src/registry.ts` |
| 改 SSE 出站帧结构 | `sink/src/types.ts`（帧体）+ `http/src/frame-io.ts`（封套），并同步检查 `packages/sdk/src/decode.ts` 与桌面端 `frame-reducer.ts` |
| 改子智能体角色、Worktree 隔离或结果回注 | `subagent/src/registry.ts`、`subagent/src/tools/` |
| 改上下文预算、微压缩或 LLM 摘要压缩 | `context/src/context.ts` |
| 改会话 JSONL 事件格式或历史折叠 | `session/src/`（注意同步 `@codingcode/sdk` 的类型重导出与桌面端渲染） |
| 改 `config.yaml` 配置字段与默认值 | `infra/src/config.ts` |
| 改模型清单或供应商适配 | `config/models.json`、`model/src/` |
| 改语音转写契约或转写提供方适配 | `transcription/src/`、`infra/src/config.ts` |
| 改 HTTP 路由或请求处理 | `http/src/app.ts`、`http/src/routes/*.ts` |
| 改全量依赖装配或服务启动流程 | `app/src/layer.ts`、`app/src/cli.ts` |

---

## 5. 跨包硬不变量（改代码前必须确认未破坏）

1. **Agent 核心零协议与零工具实现耦合**：`@codingcode/agent` 不持有会话存储实现、不感知 HTTP/SSE（严禁依赖 `http`），也不直接 import 任何具体工具包（含 `fs` / `bash` / `jobs` / `web` / `browser` / `ptc` / `todo` / `askuser` / `subagent`），也不在 `agent`、`context`、`memory` 中硬编码具体工具名；工具行为属性通过 `ToolDefinition` 元数据声明，只在 `app/src/layer.ts` 统一注册进 `ToolRegistry`。
2. **`claim` 先于一切副作用，`settle` 幂等唯一收尾**：`turn.claim(sessionId, ...)` 必须在写转录、建检查点之前执行，并发冲突直接拒绝；任何正常、中断、超步数或异常退出路径都必须收敛到幂等的 `settle`，确保 `wait` 与子会话回收不挂死。
3. **`sink.attach` 先于 `turn.transition(start)`**：同一会话的所有模块（回合、审批、`todo_write`、`ask_user`、子智能体、状态机）往同一个 `EventSink` 队列投帧以保证严格全序；挂载队列必须在发出 `start` 帧之前完成，否则出生帧丢失。
4. **异步消息投递“先落转录盘、后入 Mailbox”**：`subagent_result`、`send_message` 与后台任务结算 `job_settlement` 必须先 `session.appendEvent` 写入目标会话转录文件，再 `mailbox.offer` 唤醒；顺序颠倒会在崩溃窗口丢失事实，且跨回合吸收依赖事件 `uuid` 幂等去重。
5. **子智能体转录扁平归属顶层主会话**：多层嵌套委派时，所有后代子会话的转录一律按 `parentChain` 末位（顶层根会话）存放在 `sessions/<rootSessionId>/subagents/<childSessionId>.jsonl`，禁止逐层目录嵌套；沙箱模式不得超越父会话的 `SandboxMode` 等级。
6. **端口由操作系统原子分配**：`cli.ts` 固定监听端口 `0`，就绪后向 stdout 打印 `CODINGCODE_SERVER_READY:<port>` 供桌面端或调用方读取，禁止硬编码监听端口。
