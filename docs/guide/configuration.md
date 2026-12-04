# 配置与规则指南

Coding Code 的全局配置存放在 `~/.codingcode/`，项目级配置存放在工作区根目录的 `.codingcode/` 与 `./AGENTS.md`。本文档说明全部配置文件的位置、`config.yaml` 选项与规则注入机制。

---

## 1. 配置文件与数据目录总览

| 文件 / 目录 | 位置 | 作用域 | 用途 | 详见 |
|---|---|---|---|---|
| `config.yaml` | `~/.codingcode/config.yaml` | 全局 | 应用主配置（步数、权限模式、默认模型、记忆、子智能体、网络搜索/抓取提供方与语音转写） | 本文档 §2 |
| `rules.md` | `~/.codingcode/rules.md` | 全局 | 全局提示词规则，对所有项目生效 | 本文档 §3 |
| `AGENTS.md` | `<project>/AGENTS.md` | 项目 | 项目级规则与工程约定，注入当前项目会话 | 本文档 §3 |
| `mcp.yaml` | `~/.codingcode/mcp.yaml`<br>`<project>/.codingcode/mcp.yaml` | 全局 + 项目 | MCP 外部工具与资源服务配置（同名按项目级覆盖） | [tools-and-mcp.md](tools-and-mcp.md) |
| `hooks.yaml` | `~/.codingcode/hooks.yaml`<br>`<project>/.codingcode/hooks.yaml` | 全局 + 项目 | 子进程钩子配置（按 `name` 字段级合并） | [hooks-and-skills.md](hooks-and-skills.md) |
| `skills/` | `~/.codingcode/skills/`<br>`<project>/.codingcode/skills/` | 全局 + 项目（含内置技能） | `SKILL.md` 技能包目录 | [hooks-and-skills.md](hooks-and-skills.md) |
| `memory.md` | `<project>/.codingcode/memory.md` | 项目 | 跨会话长期记忆 Markdown 文件 | [session-and-memory.md](session-and-memory.md) |
| `automations.yaml` | `~/.codingcode/automations.yaml` | 全局 | Cron 定时自动化任务定义（支持文件变更热重载） | [session-and-memory.md](session-and-memory.md) |
| `project/` | `~/.codingcode/project/<encoded-cwd>/` | 按工作区隔离 | 会话 JSONL 转录与任务进度（`sessions/`）、后台任务溢出日志（`sessions/<id>/jobs/`）、子智能体隔离工作树（`worktrees/`）、多模态资产（`assets/`）与 Shadow Git 检查点仓库 | [session-and-memory.md](session-and-memory.md) |

---

## 2. 应用主配置（`~/.codingcode/config.yaml`）

服务首次启动时，若 `~/.codingcode/config.yaml` 不存在会自动按默认值生成；读取时与内置默认配置深度合并（只写需要覆盖的字段即可），且每个回合启动时动态读取最新 `maxSteps` 与 `maxStopContinuations`。

### 完整配置示例

```yaml
maxSteps: 200                   # 单回合最大推理步数（正整数 >= 1）
maxStopContinuations: 2         # agent.turn.stop 钩子触发的最大连续续行次数（整数 >= 0）
permissionMode: askBeforeExec   # 默认权限模式：askBeforeExec | bypass | unrestricted

# activeModel:                  # 可选：全局默认激活模型（见 config/models.json 的 id）
#   model: "deepseek-v4-pro"
#   apiKeyEnv: "DEEPSEEK_API_KEY"

context:
  compactionModel: ""           # 上下文摘要压缩模型，空字符串回退当前会话模型

memory:
  enabled: false                # 是否开启跨会话长期记忆
  model: ""                     # 记忆提取模型，空字符串回退当前会话模型
  promptMaxBytes: 8192          # 单次注入 system prompt 的最大记忆字节数

subagent:
  maxBackground: 4              # 单个父会话允许并发运行的后台子智能体上限

web:
  searchProvider: auto          # 网页搜索提供方：auto | openai | deepseek | tavily | brave
  fetchProvider: http           # 网页抓取提供方：http | deepseek
  deepseek:
    baseUrl: "https://api.deepseek.com/v1/tools"
    apiKeyEnv: "DEEPSEEK_API_KEY"
  tavily:
    baseUrl: "https://api.tavily.com"
    apiKeyEnv: "TAVILY_API_KEY"
  brave:
    baseUrl: "https://api.search.brave.com"
    apiKeyEnv: "BRAVE_API_KEY"
  openai:
    baseUrl: "https://api.openai.com/v1"
    apiKeyEnv: "OPENAI_API_KEY"
    model: "gpt-4o-mini"

transcription:
  enabled: true                 # 是否在桌面端输入框启用语音转文字
  driver: openai-compatible     # 转写驱动：openai-compatible | deepseek | mimo
  baseUrl: "https://api.openai.com/v1"
  apiKeyEnv: "OPENAI_API_KEY"
  model: "whisper-1"
  language: ""                  # 可选 ISO-639-1 语言代码（如 zh / en），留空自动识别
```

### 字段说明

| 字段 | 默认值 | 说明 |
|---|---|---|
| `maxSteps` | `200` | 单个回合内模型推理步数上限（须为 `>= 1` 的安全整数，非法值自动回退为 `200`）；超限且仍请求工具时以 `maxSteps` 结束 |
| `maxStopContinuations` | `2` | `agent.turn.stop` 钩子返回 `continue` 时的最大续行次数（须为 `>= 0` 的安全整数，非法值自动回退为 `2`），防止无限循环 |
| `permissionMode` | `'askBeforeExec'` | 新会话默认权限模式；非法值自动回退为 `'askBeforeExec'`（详见 [security-sandbox.md](security-sandbox.md)） |
| `activeModel` | 未设置 | 全局激活模型（含 `model` 与 `apiKeyEnv`）；未设置时无全局默认模型，需在桌面端选择模型、通过 `setSessionModel` 设定全局模型，或在请求中显式传入 `model` |
| `context.compactionModel` | `''` | LLM 上下文摘要压缩所用模型 ID，留空复用会话当前模型 |
| `memory.enabled` | `false` | 启用后自动注入并在会话结束时更新 `<project>/.codingcode/memory.md` |
| `memory.model` | `''` | 长期记忆提取所用模型 ID，留空复用会话当前模型 |
| `memory.promptMaxBytes` | `8192` | 注入系统提示词时的记忆字节预算上限 |
| `subagent.maxBackground` | `4` | 同一父会话下同时处于 `running` 状态的子智能体数量上限 |
| `web.searchProvider` | `'auto'` | `web_search` 提供方：`'auto'` 在全局 `activeModel` 使用 `OPENAI_API_KEY` 且已配置该密钥时优先复用 `'openai'`，否则按本地已配置的环境变量密钥依次选用 Tavily → Brave → OpenAI → DeepSeek（均未配置时回退 `'deepseek'`）；也可显式固定为 `'openai'`、`'deepseek'`、`'tavily'` 或 `'brave'` |
| `web.fetchProvider` | `'http'` | `fetch_url` 提供方：`'http'` 直接抓取并经 Readability + Turndown 提纯正文（带 SSRF 防护），或 `'deepseek'` 经工具接口抓取 |
| `web.deepseek.*` | `https://api.deepseek.com/v1/tools` / `'DEEPSEEK_API_KEY'` | DeepSeek Web 工具服务地址与 API Key 环境变量名 |
| `web.tavily.*` | `https://api.tavily.com` / `'TAVILY_API_KEY'` | Tavily Search API 地址与 API Key 环境变量名 |
| `web.brave.*` | `https://api.search.brave.com` / `'BRAVE_API_KEY'` | Brave Search API 地址与 API Key 环境变量名 |
| `web.openai.*` | `https://api.openai.com/v1` / `'OPENAI_API_KEY'` / `'gpt-4o-mini'` | OpenAI Responses `web_search_preview` 接口地址、API Key 环境变量名与搜索模型（配置文件只存环境变量名，不存明文密钥） |
| `transcription.enabled` | `true` | 是否启用语音转文字功能；关闭后桌面端隐藏麦克风按钮且转写接口拒绝调用 |
| `transcription.driver` | `'openai-compatible'` | 语音转写后端驱动：`'openai-compatible'`（`/audio/transcriptions`）、`'deepseek'`（`/v1/tools/asr`）或 `'mimo'`（小米 MiMo `/chat/completions` `input_audio`）；非法值自动回退为 `'openai-compatible'` |
| `transcription.baseUrl` | `'https://api.openai.com/v1'` | 转写服务根地址；未显式填写时按 `driver` 自动回退（`'openai-compatible'` 为 `'https://api.openai.com/v1'`，`'deepseek'` 为 `'https://api.deepseek.com/v1/tools'`，`'mimo'` 为 `'https://api.xiaomimimo.com/v1'`；仅支持 `http`/`https` 且不得内嵌凭据） |
| `transcription.apiKeyEnv` | `'OPENAI_API_KEY'` | 读取转写服务 API Key 的环境变量名称；未显式填写时按 `driver` 回退为 `'OPENAI_API_KEY'` / `'DEEPSEEK_API_KEY'` / `'MIMO_API_KEY'`（须为合法环境变量标识符，不存明文密钥） |
| `transcription.model` | `'whisper-1'` | 转写模型名称；未显式填写时 `'openai-compatible'` 回退为 `'whisper-1'`、`'mimo'` 回退为 `'mimo-v2.5-asr'`、`'deepseek'` 回退为 `''`（无需填写） |
| `transcription.language` | `''` | 可选识别语言代码（如 `'zh'`、`'en'`），留空由转写服务自动识别（`driver: 'deepseek'` 固定自动识别） |

### 运行端口与模型目录说明

- **HTTP 监听端口无需且不可静态配置**：服务启动时固定绑定端口 `0`，由操作系统原子分配空闲端口，随后通过标准输出打印 `CODINGCODE_SERVER_READY:<port>` 告知桌面端或外部拉起方，避免多实例端口冲突。
- **内置模型目录随仓库发布**：支持的模型厂商、API 协议、上下文窗口、最大输出 Token 与多模态/推理能力（`vision`、`audio`、`reasoning`）定义在仓库根目录的 `config/models.json` 中；运行时可通过桌面端或 SDK `clients.sessions.setSessionModel` 切换全局或单会话模型。

---

## 3. 全局与项目规则注入

规则文件使用普通 Markdown 编写，每次模型调用组装系统提示词时自动注入：

1. **全局规则**：`~/.codingcode/rules.md`（适合个人通用偏好，如回复语言、常用工具链习惯）。
2. **项目规则**：`<project>/AGENTS.md`（适合当前仓库的模块边界、编码规范、测试与提交约束）。

当两者同时存在时，全局规则在前（`## Global Rules`），项目级规则追加在后（`## Project-level Rules`）。若某文件不存在或为空则自动跳过。
