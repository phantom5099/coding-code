## 项目定位

Coding Code 是 AI 编程助手。

## 模块划分

包级（pnpm workspace）：

| 包 | 目录 | 职责 |
|---|---|---|
| `@codingcode/*` | `packages/codingcode/*` | 核心引擎多子包：agent loop、工具集、沙箱、会话与编排能力 |
| `@codingcode/sdk` | `packages/sdk` | 前后端共享帧解码与强类型 HTTP/SSE 客户端 |
| `@codingcode/desktop` | `packages/desktop` | 桌面端（Electron + React） |

`packages/codingcode/` 内部子包划分：

- `agent`：本项目核心，手写 ReAct loop 与编排；不持有 Session、不感知传输协议与具体工具实现
- `tool`：工具注册表、Strict JSON Schema 归一化、`tool_search` 延迟激活、MCP 资源工具与波次并发执行器
- `fs`：文件与检索工具（`read_file`、`list_dir`、`view_image`、V4A `apply_patch`、`search_code`、`search_files` 及 `FileObservationService`）
- `bash`：Shell 命令执行（`execute_command`，对接进程沙箱、后台任务晋升与拒绝签名识别）
- `jobs`：异步后台任务注册表（双阈值 UTF-8 环形缓冲、游标读取、Steer 早退、终态入箱及 `job_output`/`job_list`/`job_kill`）
- `web`：多源网页搜索（`web_search`）与 Readability+Turndown 正文提纯抓取（`fetch_url`，含 SSRF 防护）
- `browser`：基于 `playwright-core` 的按需无头浏览器工具（`browser_navigate`/`browser_snapshot`/`browser_act`/`browser_screenshot`）
- `ptc`：受限只读进程沙箱内的脚本编排工具（`execute_script`）
- `sandbox`：沙箱策略裁决、路径边界校验与 `@codingcode/process-sandbox` 适配
- `model`：模型目录、能力位与多模态/推理 provider 适配
- `infra`：应用配置（`config.yaml`）、YAML 存取、日志
- `mcp`：Model Context Protocol 客户端（多模态工具输出与 Resources 读取）
- `context`：上下文预算、微压缩与摘要压缩
- `memory`：跨会话长期记忆提取与 `memory_read`/`memory_write` 工具
- `checkpoint`：Shadow Git 变更跟踪、回滚与 `workspace_diff` 工具
- `hook`：可插拔钩子点
- `subagent`：子智能体委派（角色裁剪、Worktree 隔离、批量派发与多项等待）
- `skill`：全局/项目/内置 Markdown 技能装载与 `use_skill` 工具
- `approval`：五层审批决策链与沙箱提权确认
- `askuser`：用户提问挂起等待与 `ask_user` 工具（自抛 `ask_user_answered` 帧）
- `todo`：会话目录持久化任务清单与 `todo_read`/`todo_write` 工具（自抛 `todo_event` 帧）
- `session`：JSONL 事件流持久化、媒体资产物化与 UI 投影
- `turn`：回合状态机、Steer 槽与子会话等待收敛
- `mailbox`：子智能体消息与后台任务结算通知队列
- `sink`：实时事件帧广播通道
- `scheduler`：`automations.yaml` 监听热重载与 Cron 定时调度
- `rules`：全局 / 项目级 `AGENTS.md` 规则装载
- `http`：HTTP / SSE 路由入口
- `util`：通用件（`error` / `result` / `path` / `media` / `enums`），不指向任何业务子包
- `app`：CLI 与组合根（`layer.ts` 全量装配）
- 类型归属：类型跟拥有者走——仅本模块用的进本模块 `types.ts`；跨模块一律 `import type` 指向对方的 `types.ts`

## 开发规则

- 禁止用户当前轮未明确要求就主动修改仓库中任何内容，包括源代码、配置文件、文档等
- 禁止用户当前轮未明确要求就主动进行 reset、commit、push 等相关会影响 git 历史或者当前仓库代码的操作，仅用户显式要求进行某类操作才能进行；仅允许 `git diff`、`git log` 等无副作用的操作可以自主进行
- 禁止未在用户指示下补充测试，当开发任务完成后，给用户报告完成程度，由用户决定针对哪些部分写测试
- 禁止只是修改代码格式的无效修改，污染diff内容
- 禁止将工具执行细节泄漏到 agent 编排层及其他模块，agent 只依赖端口契约，不得 import 工具实现
- 禁止将传输协议细节（HTTP / SSE）泄漏到 agent 核心及其他模块，agent 不得依赖 `server/`、`client/`
- 不允许假设“这是未来需要扩展的”，所以现在就不做，应该贴合用户的实际要求
- 不允许总是有阶段性计划，分阶段完成很容易导致过程产生一堆没用的死代码
- 不许兼容、兜底旧代码
- 修改过程中发现错误，如果是本次范围就修改（包括测试），否则要在最后指出
- 仅允许使用简短注释

## 测试规则

**唯一判据**：改生产代码的逻辑，测试必须失败；改不影响行为的文案、命名、注释、格式，测试不应失败。不满足此判据的用例一律不写。

**该怎么写**：

- 只断言可观察的行为：给定输入 → 返回值、副作用、状态变化、抛出的错误。断言对象是生产代码的结果，不是测试里自造的数据。
- 采用 Arrange-Act-Assert：一段准备、一段触发、一段断言，一个用例只验证一个概念。
- 用例名描述行为与预期，不描述实现细节。
- 覆盖边界与失败路径（边界值、空集合、错误分支），这里才是缺陷高发区。
- 按层级选择：纯函数用单元测试；跨模块链路用集成测试（mock 掉外部依赖如 LLM），验证真实装配后的端到端行为。

**禁止写的类型**：

1. 文案 / 提示词断言——断言提示词、系统说明、注释、UI 文案包含或不再包含某个字符串。提示词是产品内容，其变更由人工评审守护，不写成测试。
2. 类型形状断言——运行时断言某字面量有哪些字段、字段是什么类型。类型正确性由 `tsc` 保证，这类断言恒真且零信息量；确需钉住类型时用编译期的 `@ts-expect-error` / `expectTypeOf`，不要写成运行时 `expect`。
3. 存在性 / 导出断言——断言文件存在、类 / 函数 / layer 已导出、方法存在。真断裂时编译与上层用例会同时失败，此类用例不提供额外信息。
4. 常量钉死——断言常量等于它自身的字面量。需要守护的是行为，不是常量的副本。
5. 测试内重新实现逻辑——在测试里重写一遍待测算法再断言自己写的副本，只证明写法一致，发现不了实现缺陷。
6. 源码文本 / 结构扫描——用字符串或正则解析源码断言导入、布局或写法。这属于静态分析：类型与导入可解析性由 `tsc` 保证，无需重复。
7. 占位 / 恒真断言——`expect(true).toBe(true)`、只 `toBeDefined()` 不校验值、以及无论如何都会通过的断言。
8. 重复用例——与已有用例覆盖同一行为的副本；发现重复应合并，不要并存。

**其他**：

- 测试必须独立、确定、可任意顺序执行，不依赖执行顺序或共享可变状态（每个用例自备数据并自行清理）。
- 不为「将来可能的变化」预留用例，只覆盖当前真实存在的行为。
- 新增 / 删除测试前先取得用户许可（见「开发规则」）。

## 其他规则

- 用户要求回答问题时，必须清晰回答每一点问题，不得遗漏
- 用户给出明确代码块、函数，禁止浪费时间在思考上，优先调用工具阅读源码
- 禁止编造任何证据、方案或者代码现状等内容
- 关于 TypeScript 规范，参考 TypeScript 官方文档，不得使用非官方推荐的方案
- 设计方案后，须深入解释每一步的理由
- 关于方案设计，禁止自己编造，只允许查找社区中的成熟实现，且输出时必须贴出相应来源，来源必须真实，保证用户能够打开链接、经得起二次验证
