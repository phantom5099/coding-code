# 工具与 MCP 扩展指南

本文档说明 Coding Code 的全部内置工具以及通过 Model Context Protocol（MCP）接入外部工具服务的配置方式。

---

## 1. 内置工具一览

核心引擎内置 6 个工具域共 17 个工具，在组合根统一注册：

### 1.1 文件与代码检索（`@codingcode/fs`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `read_file` | 按行读取文件内容并附带行号 | `path`、`offset`（默认 `1`）、`limit`（默认 `200`，最大 `500`） |
| `write_file` | 创建或全量覆盖文件 | `path`、`content` |
| `edit_file` | 精确替换文件中的目标文本片段 | `path`、`old_string`、`new_string` |
| `search_code` | 基于 ripgrep 在工作区内按文本或正则搜索代码 | `pattern`、`glob`（默认 `'**/*'`）、`max_results`（默认 `30`，最大 `100`） |
| `search_files` | 在工作区内按 glob 查找文件路径（自动忽略 `.git`、`node_modules`、`dist` 与 `.gitignore` 规则） | `pattern`、`path`（默认 `'.'`）、`max_results`（默认 `50`，最大 `500`） |

### 1.2 命令执行（`@codingcode/bash`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `execute_command` | 在受控沙箱与审批策略下执行 Shell 命令 | `command`、`cwd`（可选，默认项目根目录）、`timeout_ms`（默认 `30000`） |

### 1.3 网络访问（`@codingcode/web`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `fetch_url` | 抓取指定 HTTP(S) URL 的文本或 Markdown 内容 | `url`、`max_length`（默认 `100000`，最大 `500000`） |
| `web_search` | 通过配置的搜索提供方检索网页标题、链接与摘要 | `query`（`1..128` 字符）、`max_results`（默认 `8`，最大 `20`） |

### 1.4 会话任务清单（`@codingcode/todo`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `todo_write` | 全量替换当前会话的多步任务进度表 | `plan: Array<{ step, status: 'pending' \| 'in_progress' \| 'completed' }>` |
| `todo_read` | 读取当前会话任务进度表（常用于历史工具结果被压缩后核对已完成项） | 无参数 |

### 1.5 结构化用户提问（`@codingcode/askuser`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `ask_user` | 向终端用户发起单选、多选或自由文本问题并挂起等待回答 | `questiontype: 'single' \| 'multiple' \| 'text'`、`question`、`options?`（单选/多选时 `2..4` 项） |

### 1.6 子智能体编排（`@codingcode/subagent`）

| 工具名 | 用途 | 主要参数 |
|---|---|---|
| `spawn_agent` | 后台派生独立子会话执行任务并立即返回其 `sessionId` | `agentName`、`description`、`prompt`、`model?`、`systemPrompt?` |
| `wait_agent` | 阻塞等待子会话完成且结果已投递回父会话（返回 `completed` / `failed` / `timeout`） | `sessionId`、`timeoutMs?`（`10000..3600000`，默认 `30000`） |
| `resume_agent` | 携带既有完整上下文继续一个已结束或被中断的子会话 | `sessionId`、`prompt`、`model?` |
| `send_message` | 向祖先会话或直属子会话投递消息（收件方在下一 step 边界读取，不主动唤醒空闲会话） | `sessionId`、`message` |
| `interrupt_agent` | 中断正在运行的直属子会话当前回合（保留转录供后续 `resume_agent` 恢复） | `sessionId` |
| `list_agents` | 查看当前会话直属子智能体列表、实时状态与任务简介 | 无参数 |

> 标记为 `concurrencySafe: true` 的只读/无冲突工具在同一批次内并行执行；涉及写文件或命令执行的非并发安全工具按顺序串行执行。

---

## 2. MCP 服务配置

Coding Code 原生支持 Model Context Protocol，可将外部本地进程或远程 HTTP 工具服务并入会话工具目录。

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
| `env` | `Record<string, string>` | — | `stdio` 子进程附加环境变量 |
| `url` | `string` | — | 未提供 `command` 时采用 `StreamableHTTP` 远程传输 |
| `headers` | `Record<string, string>` | — | `StreamableHTTP` 请求头 |
| `concurrency` | `number` | `3` | 对该服务允许的最大并发工具调用数 |
| `autoReconnect` | `boolean` | `true` | 连接断开后是否自动重连 |

### 2.4 连接同步生命周期

MCP 连接按工作区路径隔离维护。每个回合启动时自动比对最新合并配置与当前连接：新增启用项自动连接并拉取 `listTools()`，禁用或删除项自动断开清理；单个 MCP 服务连接失败只记录日志，不阻塞主会话继续运行。
