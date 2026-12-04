# 工具与 MCP 扩展指南

本文档说明 Coding Code 的全部内置工具、按需工具搜索（`tool_search`）机制，以及通过 Model Context Protocol（MCP）接入外部工具与资源服务的配置方式。

---

## 1. 内置工具一览

核心引擎内置 13 个工具组共 **35 个内置工具**，在组合根统一注册。其中低频或高 Schema 开销工具默认标记为延迟加载（下表名称带 `*` 号），默认不向模型下发完整参数 Schema，仅在 `tool_search` 工具描述中附带一行名称与简介摘要，模型按需调用 `tool_search` 激活后才在下一 step 注入完整 JSON Schema。

### 1.1 元工具、动态 MCP 管理与资源（`@codingcode/tool`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `tool_search` | 按关键字搜索并激活延迟加载工具（含带 `*` 的内置工具与超阈值外部 MCP 工具），使其完整 Schema 在下一 step 生效 | `query`（关键字或 `'*'` 列出全部） |
| `manage_mcp` | 查看、新增、更新、启用、禁用或删除项目级 `.codingcode/mcp.yaml` 服务配置，写后立即重连探活并使新挂载的 `<server>:<tool>` 在下一 step 可直接调用（仅限顶层会话修改，禁止子智能体与受限无人值守会话调用写操作） | `action`（`'list' \| 'add' \| 'update' \| 'remove' \| 'enable' \| 'disable'`）、`name?`、`command?`、`args?`、`env?`、`cwd?`、`url?`、`headers?`、`enabled?`、`concurrency?`、`autoReconnect?` |
| `list_mcp_resources`* | 列出当前项目已连接 MCP 服务暴露的资源列表 | `server?`（可选服务名过滤） |
| `read_mcp_resource`* | 读取指定 MCP 服务的资源文本或二进制媒体内容 | `server`、`uri` |

### 1.2 文件补丁、目录、视觉与代码检索（`@codingcode/fs`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `read_file` | 按行分页读取文本文件并附带 1 起始行号（拦截二进制与图片文件，单行上限 `2000` 字符、单次上限 `50KB`，同时记录文件 SHA-256 快照供 `apply_patch` 校验） | `path`、`offset`（默认 `1`）、`limit`（默认 `200`，最大 `2000`） |
| `list_dir` | 按受控深度列出目录结构、子目录与文件大小（自动跳过 `.git`、`node_modules`、`dist`、`.next`、`.turbo`） | `path?`（默认项目根目录）、`depth?`（`1..5`，默认 `2`）、`max_entries?`（`1..1000`，默认 `200`） |
| `view_image` | 读取本地图片（PNG / JPEG / GIF / WebP，上限 `10MB`）供具备 `vision` 能力的模型查看界面截图或架构图 | `path` |
| `apply_patch` | 使用 V4A 补丁格式（`*** Begin Patch` ... `*** End Patch`）原子执行单文件或多文件新建、修改、移动与删除；支持四级上下文模糊匹配，更新或删除既有文件前强制校验 `read_file` 记录的未变更快照 | `patch` |
| `search_code` | 基于 ripgrep 在工作区内按正则或字面量检索代码 | `pattern`、`path?`（默认 `'.'`）、`glob`（默认 `'**/*'`）、`case_sensitive?`、`fixed_strings?`、`context_lines?`（`0..10`）、`output_mode?`（`'content' \| 'files_with_matches' \| 'count'`）、`max_results`（默认 `30`，最大 `200`） |
| `search_files` | 基于 ripgrep 按 glob 查找文件路径并按最近修改时间（`mtime`）降序排列，遵守 `.gitignore` | `pattern`、`path`（默认 `'.'`）、`max_results`（默认 `50`，最大 `500`） |

### 1.3 命令执行与后台任务（`@codingcode/bash`、`@codingcode/jobs`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `execute_command` | 在受控沙箱与审批策略下执行 Shell 命令（Windows 优先使用 UTF-8 预置的 `pwsh` / `powershell`，POSIX 使用 `$SHELL`）；前台输出采用头 `15KB` + 尾 `45KB` 截断，超 `timeout_ms` 未结束时自动转为后台任务并返回 `job_id` | `command`、`cwd?`、`timeout_ms`（默认 `30000`）、`run_in_background?`、`sandbox_permissions?`（`'use_default' \| 'require_escalated'`）、`justification?` |
| `job_output` | 按会话内游标增量读取后台任务未读输出，可选阻塞等待任务结束（收到用户中途插话 steer 时提前返回） | `job_id`、`wait`（默认 `false`）、`timeout_ms`（`100..300000`，默认 `30000`）、`max_bytes`（`256..262144`，默认 `65536`） |
| `job_list` | 查看当前会话持有的全部后台任务状态、退出码与未读字节数 | 无参数 |
| `job_kill` | 终止当前会话下指定的运行中后台任务 | `job_id` |

### 1.4 网络访问与无头浏览器（`@codingcode/web`、`@codingcode/browser`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `fetch_url` | 抓取 HTTP(S) 页面并通过 Readability + Turndown GFM 提纯正文 Markdown（内置 DNS 解析与私网/环回/云元数据 IP SSRF 拦截） | `url`、`max_length`（默认 `50000`，最大 `500000`） |
| `web_search` | 通过配置的搜索提供方检索网页标题、链接与摘要，支持域名白名单/黑名单过滤 | `query`（`1..256` 字符）、`max_results`（默认 `8`，最大 `20`）、`allowed_domains?`、`blocked_domains?` |
| `browser_navigate`* | 驱动会话级无头 Chromium 访问目标 HTTP(S) URL，返回最终地址、标题与控制台错误日志 | `url`、`wait_until?`（`'load' \| 'domcontentloaded' \| 'networkidle'`，默认 `'domcontentloaded'`） |
| `browser_snapshot`* | 获取当前浏览器页面或指定选择器的语义化 ARIA 无障碍树快照与最新控制台错误 | `selector?`（默认 `'body'`） |
| `browser_act`* | 在当前页面执行元素交互或页面内脚本求值（`action: 'evaluate'` 需经审批确认） | `action`（`'click' \| 'fill' \| 'press' \| 'select' \| 'hover' \| 'evaluate'`）、`selector?`、`role?`、`name?`、`value?` |
| `browser_screenshot`* | 截取当前浏览器视口、整页或指定元素的 PNG 截图，作为多模态图像返回给支持 `vision` 的模型 | `full_page?`（默认 `false`）、`selector?` |

### 1.5 受限脚本编排（`@codingcode/ptc`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `execute_script`* | 在强制 `read-only` 且禁网的沙箱子进程中运行异步 JS/TS 编排脚本，可通过宿主 RPC 调用只读工具（`tools.readFile`、`tools.listDir`、`tools.searchCode`、`tools.searchFiles`，上限 `200` 次）并汇总返回结果（上限 `30KB`），避免大批量扫描塞满主会话上下文 | `code`、`timeout_ms?`（`500..120000`，默认 `30000`） |

### 1.6 会话交互、技能、记忆与检查点

| 工具名 | 所属包 | 用途 | 主要参数 |
|---|---|---|---|
| `todo_write` | `@codingcode/todo` | 全量更新当前会话的多步任务进度表并实时同步客户端状态栏 | `plan: Array<{ step, status: 'pending' \| 'in_progress' \| 'completed' }>` |
| `todo_read` | `@codingcode/todo` | 读取当前会话任务进度表 | 无参数 |
| `ask_user` | `@codingcode/askuser` | 向用户发起单选、多选或自由文本提问并挂起等待回答 | `questiontype: 'single' \| 'multiple' \| 'text'`、`question`、`options?`（单选/多选时 `2..4` 项） |
| `use_skill` | `@codingcode/skill` | 按技能名加载内置、全局或项目级 `SKILL.md` 的完整操作说明与资源目录路径 | `name` |
| `memory_read` | `@codingcode/memory` | 读取当前项目持久化记忆 `.codingcode/memory.md` | 无参数 |
| `memory_write` | `@codingcode/memory` | 原子写入或更新项目记忆 `.codingcode/memory.md`（上限 `16KB`） | `content` |
| `workspace_diff` | `@codingcode/checkpoint` | 查看当前会话最新或指定轮次（`turn_id`）相对 Shadow Git 检查点的未提交变更摘要与补丁 | `turn_id?` |

### 1.7 子智能体编排（`@codingcode/subagent`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `spawn_agent` | 后台派生独立子会话执行任务并立即返回 `sessionId`；`explorer` / `reviewer` 角色强制只读工具集与 `read-only` 沙箱，`isolation: 'worktree'` 为子会话创建独立分离的 Git 工作树 | `agentName`、`description`、`prompt`、`role?`（`'explorer' \| 'worker' \| 'reviewer'`）、`isolation?`（`'shared' \| 'worktree'`）、`model?`、`systemPrompt?` |
| `spawn_agents_batch` | 按数组条目与 `{{field}}` 模板批量并发派生多个同构子智能体（受 `subagent.maxBackground` 配额约束） | `items`（`1..16` 项）、`prompt_template`、`role?`（默认 `'explorer'`）、`max_concurrency?`（`1..8`） |
| `wait_agent` | 阻塞等待一个或多个子会话完成（支持全部完成或任一完成即返回，收到用户中途插话 steer 时提前让出） | `session_ids`（`1..16` 个）、`return_when?`（`'all' \| 'any'`，默认 `'all'`）、`timeoutMs?`（`10000..3600000`，默认 `30000`） |
| `resume_agent` | 携带既有完整转录继续一个已结束或被中断的子会话 | `sessionId`、`prompt`、`model?` |
| `send_message` | 向祖先会话或直属子会话投递消息（收件方在下一 step 边界读取，不主动唤醒空闲会话） | `sessionId`、`message` |
| `interrupt_agent` | 中断正在运行的直属子会话当前回合（保留转录供后续 `resume_agent` 恢复） | `sessionId` |
| `list_agents` | 查看当前会话直属子智能体列表、实时状态与任务简介 | 无参数 |

> 标记为 `concurrencySafe: true` 的只读/无冲突工具在同一批次内并行执行；涉及写文件、进程控制或页面操作的非并发安全工具按顺序串行执行。所有暴露给模型的工具参数 Schema 自动递归收口为严格模式（`additionalProperties: false`），便于兼容厂商启用服务端结构化工具参数约束。

---

## 2. MCP 服务配置

Coding Code 原生支持 Model Context Protocol，可将外部本地进程或远程 HTTP 工具与资源服务并入会话工具目录。当工作区接入的外部 MCP 工具总数超过 `5` 个时，MCP 工具默认转为延迟加载并通过 `tool_search` 按需激活，避免大量外部 Schema 占满上下文窗口；MCP 工具返回的文本、图片与嵌入资源均原样保留多模态内容块。

### 2.1 配置文件层级与合并

| 级别 | 路径 | 规则 |
|---|---|---|
| 全局 | `~/.codingcode/mcp.yaml` | 对所有项目生效 |
| 项目 | `<project>/.codingcode/mcp.yaml` | 仅对当前项目生效；与全局同名（`name` 相同）时按项目配置覆盖 |

配置中的所有字符串字段均支持 `${ENV_VAR}` 环境变量展开（未定义变量展开为空串）。

### 2.2 配置示例

```yaml
servers:
  # stdio 传输：拉起本地子进程通信
  - name: filesystem
    enabled: true
    command: npx
    args: ["-y", "@modelcontextprotocol/server-filesystem", "/path/to/allowed-dir"]
    env:
      LOG_LEVEL: "info"
    concurrency: 3
    autoReconnect: true

  # StreamableHTTP 传输：连接远程 MCP 服务
  - name: remote-search
    url: https://mcp.example.com/api
    headers:
      Authorization: "Bearer ${MCP_API_TOKEN}"
    concurrency: 5
```

### 2.3 字段说明

| 字段 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `name` | `string` | 必填 | 服务唯一标识；导入的工具自动命名为 `<name>:<toolName>` 避免重名冲突 |
| `enabled` | `boolean` | `true` | 设为 `false` 时不建立连接且屏蔽其工具（可在项目层写最小补丁单独禁用某个全局服务） |
| `command` | `string` | — | 提供该字段时采用 `stdio` 子进程传输 |
| `args` | `string[]` | — | `stdio` 子进程命令行参数 |
| `env` | `Record<string, string>` | — | `stdio` 子进程附加环境变量（凭据通过 `${VAR_NAME}` 引用） |
| `cwd` | `string` | 项目根目录 | `stdio` 子进程启动工作目录 |
| `url` | `string` | — | 未提供 `command` 时采用 `StreamableHTTP` 远程传输 |
| `headers` | `Record<string, string>` | — | `StreamableHTTP` 请求头（凭据通过 `${VAR_NAME}` 引用） |
| `concurrency` | `number` | `3` | 对该服务允许的最大并发工具调用数 |
| `autoReconnect` | `boolean` | `true` | 连接断开后是否自动重连 |

### 2.4 连接同步与会话内动态挂载生命周期

MCP 连接按工作区路径隔离维护并保存运行时配置指纹：
- **回合间同步**：每个回合启动时自动比对最新合并配置与当前连接指纹——新增或配置变更项自动重连并拉取工具列表，禁用或删除项自动断开清理；启动期单个服务连接失败只记录日志，不阻塞主会话运行。
- **回合内自挂载**：顶层会话可通过 `manage_mcp` 在回合中按需向 `<project>/.codingcode/mcp.yaml` 添加或启用 MCP 服务并立即探活（失败时返回底层错误与子进程 `stderr` 尾部供修正），每个推理 step 头部动态刷新工具快照，使新挂载工具在同一回合的下一 step 立即可调。
- **按注解差异化审批**：声明了 `annotations.readOnlyHint: true` 的外部 MCP 工具按只读放行且允许同批并发；未声明或为 `false` 的非只读 MCP 工具走标准审批确认，并在 `read-only` 沙箱下禁止调用。
