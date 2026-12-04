<div align="center">

# Coding Code

**手写 ReAct Loop · 零 Agent 框架依赖 · 原生沙箱与桌面端**

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

面向真实代码仓库的 AI 编程助手。核心引擎手写 ReAct 循环并以独立 HTTP/SSE 服务运行，内置多子智能体后台委派、正交回合状态机、多层审批与进程级沙箱隔离、Shadow Git 检查点回滚、两层上下文压缩、MCP 扩展与 Electron 桌面工作台。

</div>

---

## 核心特性

- **手写 ReAct 引擎**：不依赖外部 Agent 框架，回合循环、中途插话（steer）、延迟工具按需激活（`tool_search`）、停止续行与流式帧全序投递完全自控。
- **后台子智能体、异步任务与 Mailbox**：通过 `spawn_agent` / `spawn_agents_batch` 按角色（`explorer` / `worker` / `reviewer`）与可选 Git Worktree 物理隔离派生子会话；长耗时命令支持后台运行与超时无损转后台 Job，终态统一遵循“先落盘转录、再入 Mailbox”回注唤醒。
- **原子文件补丁与安全工具链**：采用带会话级 SHA-256 先读后改锁的 V4A 多文件原子补丁（`apply_patch`），内置多源网页搜索与 Readability 正文提纯、按需无头浏览器（`playwright-core`）及只读进程沙箱内的 PTC 脚本编排（`execute_script`）。
- **多层审批与跨平台进程沙箱**：高危操作硬拦截 + 规则引擎 + 权限模式 + 钩子 + 用户异步确认，默认运行在 `workspace-write + 禁网` 沙箱，配合 Linux `bwrap`、macOS `seatbelt`、Windows 受限令牌与 ACL 进程隔离及按需提权确认。
- **Shadow Git 检查点与双回滚**：独立于用户 `.git` 跟踪每轮文件变更，支持按轮次预览 Diff，一键单回退代码、单回退上下文或两者同步回滚，并可从任意历史轮次分叉新会话。
- **两层上下文压缩与长期记忆**：超预算自动执行旧工具输出微压缩与结构化 LLM 摘要压缩；支持主动读写与会话收尾自动提取维护 `.codingcode/memory.md`。
- **开放扩展与热重载自动化**：原生支持 MCP（支持会话内 `manage_mcp` 按需自挂载热重连、多模态工具结果与 Resources 读取）、12 个子进程钩子点、按需加载的 `SKILL.md` 技能包与 `automations.yaml` 监听热重载定时任务。

---

## 快速开始

### 环境要求

- Node.js >= 22
- pnpm（工作区包管理器）
- 至少配置一个模型供应商的 API Key（见 `config/models.json` 中的 `api_key_env`，如 `OPENAI_API_KEY`、`DEEPSEEK_API_KEY`）

### 1. 安装依赖

```bash
git clone https://github.com/phantom5099/coding-code.git
cd coding-code
pnpm install
```

### 2. 启动核心 HTTP/SSE 服务

```bash
export DEEPSEEK_API_KEY=sk-xxx
pnpm start
```

服务自动绑定系统分配的空闲端口，就绪后向标准输出打印 `CODINGCODE_SERVER_READY:<port>`。

### 3. 启动桌面客户端

```bash
pnpm --filter @codingcode/desktop run dev
```

桌面端主进程会自动拉起核心服务并连接流式工作台。

### 4. 使用 `@codingcode/sdk` 编程接入

```typescript
import { createHttpClients, textPart } from '@codingcode/sdk';

const clients = createHttpClients('http://localhost:<port>');
const submitted = await clients.agent.submitInput([textPart('梳理当前项目的模块结构')], {
  cwd: process.cwd(),
  model: 'deepseek-v4-pro',
});

if (submitted.kind === 'turn') {
  for await (const frame of submitted.stream) {
    if (frame.family === 'event' && frame.event.type === 'text_delta') {
      process.stdout.write(frame.event.text);
    }
  }
}
```

---

## 系统架构

```text
┌──────────────────────────────────────────────────────────────┐
│  客户端层                                                    │
│  @codingcode/desktop (Electron + React)                      │
│          │                                                   │
│          ▼                                                   │
│  @codingcode/sdk (类型化 HTTP/SSE 客户端 + 入站帧解码校验)   │
└──────────────────────────────┬───────────────────────────────┘
                               │ HTTP / SSE (有序 Frame 流)
┌──────────────────────────────┴───────────────────────────────┐
│  核心引擎层 (@codingcode/* 多包无环装配，Effect Layer 托管)  │
│  http / app  ──► agent (纯 ReAct 循环) ◄── subagent / scheduler│
│  turn · sink · mailbox · approval · sandbox · tool · mcp     │
│  session · context · memory · checkpoint · hook · skill      │
│  model · transcription · rules · infra · util                │
└──────────────────────────────────────────────────────────────┘
```

完整子包分层、单回合生命周期与架构决策见 [docs/architecture.md](docs/architecture.md)。

---

## 文档导航

| 主题 | 说明 | 链接 |
|---|---|---|
| 系统架构 | 三层拓扑、31 子包分层、回合状态机、子智能体/后台任务与 Mailbox 机制 | [docs/architecture.md](docs/architecture.md) |
| 配置与规则 | `~/.codingcode/config.yaml`、`rules.md`、`AGENTS.md` 与数据目录 | [docs/guide/configuration.md](docs/guide/configuration.md) |
| 权限与沙箱 | 权限模式、六阶段审批决策链、沙箱隔离与提权确认 | [docs/guide/security-sandbox.md](docs/guide/security-sandbox.md) |
| 工具与 MCP | 35 个内置工具（含 `manage_mcp` 自挂载与按需延迟加载工具）与全局/项目级 `mcp.yaml` 接入 | [docs/guide/tools-and-mcp.md](docs/guide/tools-and-mcp.md) |
| 钩子与技能 | 12 个可插拔钩子点协议与 `SKILL.md` 技能包编写 | [docs/guide/hooks-and-skills.md](docs/guide/hooks-and-skills.md) |
| 会话、记忆与自动化 | 上下文两层压缩、Shadow Git 回滚、长期记忆与 Cron 定时任务 | [docs/guide/session-and-memory.md](docs/guide/session-and-memory.md) |
| 贡献与工程规范 | 本地开发命令、代码复核规则与 PR 流程 | [CONTRIBUTING.md](CONTRIBUTING.md) · [AGENTS.md](AGENTS.md) |

---

## 技术栈

| 领域 | 选型 |
|---|---|
| 语言与模块 | TypeScript（ESM，Project References）+ pnpm workspaces |
| 依赖注入与并发 | Effect（Layer / Service / Fiber） |
| 模型接入 | Vercel AI SDK + 多协议供应商适配（内置清单 `config/models.json`） |
| HTTP / SSE 服务 | `@effect/platform` + Node HTTP Server |
| 进程沙箱 | `@codingcode/process-sandbox`（Linux `bwrap` / macOS `seatbelt` / Windows Restricted Token + ACL） |
| 桌面端 | Electron + `electron-vite` + React + Zustand + Tailwind CSS |
| 扩展协议与校验 | `@modelcontextprotocol/sdk` + Zod + YAML |
| 质量保障 | Vitest + ESLint + Prettier |

---

## 安全与许可

- 发现安全问题请通过 [GitHub Security Advisories](https://github.com/phantom5099/coding-code/security/advisories/new) 私密上报，请勿公开提交 Issue。
- 本项目基于 [MIT License](LICENSE) 开源。
