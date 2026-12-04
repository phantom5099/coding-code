# 工具系统

Coding Code 的工具系统是 Agent 与外部环境交互的唯一受控边界。全部内置工具按职责拆分为正交子包，在组合根 `packages/codingcode/app/src/layer.ts` 统一注册进 `ToolRegistryService`，`agent` 编排层仅依赖 `ToolExecutorService` 契约，不感知任何具体工具实现。

---

## 内置工具全景

标记 `*` 的工具默认开启 `deferLoading: true`，平时仅以单行摘要注入 `tool_search`，由模型按需调用 `tool_search` 激活完整 JSON Schema。

### 元工具与 MCP 资源 (`@codingcode/tool`)

| 工具 | 并发安全 | 功能 | 关键参数 |
|---|---|---|---|
| `tool_search` | 是 | 按关键词检索并激活延迟加载（`deferLoading`）工具的完整 Schema | `query: string`（传 `"*"` 列出全部） |
| `list_mcp_resources`* | 是 | 列出当前项目已连接 MCP Server 暴露的资源清单 | `server?: string` |
| `read_mcp_resource`* | 是 | 读取指定 MCP Server 资源的文本或二进制多模态内容 | `server: string`, `uri: string` |

### 文件读写、补丁与检索 (`@codingcode/fs`)

| 工具 | 并发安全 | 功能 | 关键参数 |
|---|---|---|---|
| `read_file` | 是 | 带行号分页读取文本文件（二进制拦截、单行 2000 字符与总 50KB 预算），并在 `FileObservationService` 记录 SHA-256 快照 | `path: string`, `offset?: number`, `limit?: number` |
| `list_dir` | 是 | 受限深度列出目录结构与文件字节数 | `path?: string`, `depth?: number`, `max_entries?: number` |
| `view_image` | 是 | 读取 PNG/JPEG/GIF/WebP 图片并以原生多模态 `IncomingPart` 注入视觉模型 | `path: string` |
| `apply_patch` | 否 | 基于 V4A 补丁格式（`*** Begin Patch` ... `*** End Patch`）的原子多文件新建/修改/重命名/删除，内置四级容错匹配与先读后改 SHA-256 CAS 校验 | `patch: string` |
| `search_code` | 是 | 基于 `ripgrep` 的正则/字面量代码检索，支持上下文行与 `content` / `files_with_matches` / `count` 输出模式 | `pattern: string`, `path?: string`, `glob?: string`, `case_sensitive?: boolean`, `fixed_strings?: boolean`, `context_lines?: number`, `output_mode?: string`, `max_results?: number` |
| `search_files` | 是 | 按最近修改时间（`mtime`）降序返回匹配 glob 的文件列表 | `pattern: string`, `path?: string`, `max_results?: number` |

### 命令执行与后台任务 (`@codingcode/bash` + `@codingcode/jobs`)

| 工具 | 并发安全 | 功能 | 关键参数 |
|---|---|---|---|
| `execute_command` | 否 | 在 PowerShell（Windows）或 `$SHELL`（POSIX）中执行命令；默认运行在 `workspace-write + 禁网` 沙箱，支持显式 `require_escalated` 单次提权、直接后台启动及前台超时无损转后台 Job | `command: string`, `cwd?: string`, `timeout_ms?: number`, `run_in_background?: boolean`, `sandbox_permissions?: 'use_default' \| 'require_escalated'`, `justification?: string` |
| `job_output` | 是 | 按游标增量读取后台任务未读输出（256KB 运行态 / 16KB 结算态 UTF-8 环形缓冲），支持阻塞等待至终态或用户 Steer 早退 | `job_id: string`, `wait?: boolean`, `timeout_ms?: number`, `max_bytes?: number` |
| `job_list` | 是 | 列出当前会话名下所有后台任务及未读字节状态 | 无 |
| `job_kill` | 否 | 终止当前会话名下运行中的后台任务进程树 | `job_id: string` |

### 网络搜索、正文提纯与无头浏览器 (`@codingcode/web` + `@codingcode/browser`)

| 工具 | 并发安全 | 功能 | 关键参数 |
|---|---|---|---|
| `fetch_url` | 是 | HTTP(S) 抓取并通过 Readability + Turndown GFM 将 HTML 提纯为 Markdown，内置 DNS/内网/云元数据 IP SSRF 拦截 | `url: string`, `max_length?: number` |
| `web_search` | 是 | 多源路由搜索（`auto` / `openai` / `tavily` / `brave` / `deepseek`）及域名白/黑名单过滤 | `query: string`, `max_results?: number`, `allowed_domains?: string[]`, `blocked_domains?: string[]` |
| `browser_navigate`* | 否 | 驱动会话隔离的无头 Chromium 访问目标 URL 并收集控制台异常 | `url: string`, `wait_until?: 'load' \| 'domcontentloaded' \| 'networkidle'` |
| `browser_snapshot`* | 否 | 获取当前页面 ARIA 无障碍语义树快照与控制台错误 | `selector?: string` |
| `browser_act`* | 否 | 对页面元素执行 `click` / `fill` / `press` / `select` / `hover` / `evaluate` 交互 | `action: string`, `selector?: string`, `role?: string`, `name?: string`, `value?: string` |
| `browser_screenshot`* | 否 | 截取页面或元素 PNG 截图作为多模态输入回传 | `full_page?: boolean`, `selector?: string` |

### 受限脚本编排 (`@codingcode/ptc`)

| 工具 | 并发安全 | 功能 | 关键参数 |
|---|---|---|---|
| `execute_script`* | 是 | 在 `read-only + 禁网` 进程沙箱中执行 TS/JS 编排脚本，经 `stdio` RPC 最多调用 200 次只读文件/检索工具并汇总输出 | `code: string`, `timeout_ms?: number` |

### 会话交互、记忆、技能与检查点

| 子包 | 工具 | 功能 |
|---|---|---|
| `@codingcode/todo` | `todo_read`, `todo_write` | 读写会话目录持久化的任务清单（`todo.json`），并由工具经 `EventSinkService` 自抛 `todo_event` 帧 |
| `@codingcode/askuser` | `ask_user` | 向用户发起单选/多选/文本提问，并在收到答复后自抛 `ask_user_answered` 帧 |
| `@codingcode/skill` | `use_skill` | 按名称加载全局或项目作用域 `SKILL.md` 正文（含内置 `automation` 定时任务技能） |
| `@codingcode/memory` | `memory_read`, `memory_write` | 读写项目长期记忆 `.codingcode/memory.md`（16KB 上限） |
| `@codingcode/checkpoint` | `workspace_diff` | 读取 Shadow Git 快照计算的当前会话或指定回合工作区 unified diff |

### 子智能体编排 (`@codingcode/subagent`)

| 工具 | 并发安全 | 功能 | 关键参数 |
|---|---|---|---|
| `spawn_agent` | 是 | 按角色（`explorer` / `worker` / `reviewer`）与隔离模式（`shared` / `worktree`）派发后台子智能体，终态结果写入父转录与 `MailboxService` | `agentName: string`, `description: string`, `prompt: string`, `role?: string`, `isolation?: string`, `model?: string`, `systemPrompt?: string` |
| `spawn_agents_batch` | 是 | 按条目数组与模板批量并行派发同构子智能体 | `items: object[]`, `prompt_template: string`, `role?: string`, `max_concurrency?: number` |
| `wait_agent` | 是 | 等待一个或多个子智能体 `all` / `any` 收敛，收到用户 Steer 输入时提前让出 | `session_ids: string[]`, `return_when?: 'all' \| 'any'`, `timeoutMs?: number` |
| `resume_agent` / `send_message` / `interrupt_agent` / `list_agents` | `interrupt_agent` 为否，其余为是 | 续跑已有子智能体、跨会话发信、中断运行中子智能体、列出当前子智能体状态 | `sessionId: string` 等 |

---

## 沙箱基线与审批流水线

1. **权限模式与默认沙箱基线**：
   - `askBeforeExec`：默认授予 `workspace-write` + `network: none` 沙箱策略（仅显式声明 `requestedMode: 'read-only'` 的只读子代理角色使用 `read-only`）；`execute_command`、`apply_patch`、网络工具与子代理派发进入审批决策链。
   - `bypass`：自动放行常规工具确认，但仍保持工作区沙箱边界与高危拦截（`workspace_escape`、`remote_code_fetch`、`system_configuration`）。
   - `unrestricted`：全放行且使用无限制宿主策略。
2. **显式提权（Escalation）**：
   - `execute_command` 传入 `sandbox_permissions: 'require_escalated'` 与 `justification` 时，或文件工具访问 `workspaceRoot` 外的路径时，`resolveSandboxPolicy` 生成 `SandboxEscalationRequest` 经 `ApprovalService.evaluateEscalationBatch` 请用户确认后放行（受 `parentPolicy` 上限约束）。
   - 命令在默认沙箱下因权限或断网非 0 退出且命中 `denialSignatures` 时，输出自动附带 `[Sandbox]` 提权引导提示。
3. **工具契约元数据**：
   - `ToolDefinition` 声明 `concurrencySafe`（波次并发调度）、`compactable`（历史微压缩资格）、`includeInMemory`（长期记忆提取资格）、`deferLoading`（按需 Schema 装载）及 `approval` / `describeOperation`；`agent`、`context`、`memory` 与桌面前端均不硬编码具体工具名。
