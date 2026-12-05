# 权限审批与沙箱隔离指南

Coding Code 采用**审批决策链（Approval）**与**跨平台沙箱策略（Sandbox）**双重防线保护宿主系统与代码仓库。

---

## 1. 权限模式（`PermissionMode`）

权限模式可在全局 `~/.codingcode/config.yaml` 中设定默认值，也可在创建会话或会话运行间按会话动态切换：

| 模式 | 行为说明 | 适用场景 |
|---|---|---|
| `askBeforeExec`（默认） | 拦截硬性高危操作；默认采用 `workspace-write` + 禁网沙箱基线，文件修改（`apply_patch`）、命令执行（`execute_command`）、网络访问、子智能体派发以及跨出工作区边界/请求高权限沙箱的操作均需经用户确认 | 日常本地开发（推荐） |
| `bypass` | 仍拦截硬性高危操作并执行规则引擎，但自动放行常规工具确认，沙箱默认采用 `danger-full-access` | 受控环境下的连续自动化编码 |
| `unrestricted` | 跳过审批拦截与沙箱限制，直接全部放行 | 完全隔离的容器/虚拟机环境（慎用） |

---

## 2. 审批决策链

每次工具调用或沙箱提权请求按固定顺序通过以下阶段，任一阶段给出明确 `allow` / `deny` 即终止并通过 `tool.approval.post` 钩子发出审计轨迹（`layers`）：

| 顺序 | 阶段 | 决策逻辑 |
|---|---|---|
| 1 | **Unrestricted 短路** | 若会话处于 `unrestricted` 模式，直接放行 |
| 2 | **DangerousOperation 硬拦截** | 若工具操作命中硬性高危类别（路径逃逸 `workspace_escape`、远程脚本管道拉取执行 `remote_code_fetch`、系统配置修改 `system_configuration`），直接拒绝 |
| 3 | **RuleEngine 规则匹配** | 按优先级降序匹配已注册的 glob / regex 规则，命中则返回对应动作 |
| 4 | **Bypass 模式放行** | 若会话处于 `bypass` 模式，在此阶段直接放行（注意：沙箱显式提权评估固定按 `askBeforeExec` 进入用户确认，不被 `bypass` 静默跳过） |
| 5 | **HookPreToolUse 钩子** | 触发 `tool.approval.pre` 决策钩子；返回 `deny` 或 `allow` 时直接采纳，否则继续 |
| 6 | **UserConfirmation 异步确认** | 若该操作未标记 `requiresConfirmation`，自动放行；否则向帧流投递 `approval_request` 事件并挂起当前调用，等待客户端通过审批接口回传 `'allow'` 或 `'deny'` |

---

## 3. 沙箱隔离策略（`SandboxPolicy`）

### 3.1 四级沙箱模式

| `SandboxMode` | 文件系统边界 | 网络策略 | OS 进程约束 |
|---|---|---|---|
| `read-only` | 仅允许读取工作区、已授权的 `additionalReadableRoots` 及系统只读路径，禁止任何写入 | 默认无网络（网络工具显式声明目标域名/端口时走 `allowlist`） | 启用强制隔离 |
| `workspace-write` | 允许读写工作区根路径与已授权的 `additionalWritableRoots`，以及读取 `additionalReadableRoots` | 同上 | 启用强制隔离 |
| `danger-full-access` | 不设工作区读写边界限制 | `unrestricted` | 关闭进程包裹 |
| `unrestricted` | 不设限制 | `unrestricted` | 关闭进程包裹 |

### 3.2 按需提权确认（Escalation）

在 `askBeforeExec` 模式下，当工具请求超出当前沙箱默认边界时，系统不猜测 Shell 参数，而是通过显式契约发起提权确认（动作类型为 `'sandbox'`）：

1. **命令级显式提权**：`execute_command` 默认在 `workspace-write` + 禁网沙箱内运行；若命令因沙箱权限或禁网失败，工具输出会附带 `[Sandbox]` 诊断提示，模型可在确有必要时携带 `sandbox_permissions: 'require_escalated'` 与 `justification` 重新调用，经用户批准后以 `danger-full-access` 执行该命令。
2. **工作区外路径授权**：当文件检索/读取工具（`read_file`、`list_dir`、`view_image`、`search_code`、`search_files`）或补丁工具（`apply_patch`）访问工作区外的目标路径时，`resolveSandboxPolicy` 自动生成包含对应父目录 `additionalReadableRoots` 或 `additionalWritableRoots` 的提权请求；用户批准后，授权目录在当前回合后续 step 中持续有效。
3. **只读基线向可写升级**：当基线处于 `read-only` 且无父会话上限锁定时，写操作在 `askBeforeExec` 下会请求升级至 `workspace-write`，其余非放行模式下直接拒绝。

### 3.3 跨平台进程隔离后端

当 `execute_command` 或 `execute_script` 在 `read-only` 或 `workspace-write` 模式下执行时，底层由 `@codingcode/process-sandbox` 按宿主操作系统施加原生隔离：

- **Linux**：Bubblewrap（`bwrap`）挂载命名空间、PID 命名空间与网络命名空间隔离（完整强制）。
- **macOS**：Seatbelt（`sandbox-exec`）配置文件限制文件读写与网络访问（完整强制）。
- **Windows**：受限令牌（Restricted Token）+ 低完整性级别（Low Integrity Level）+ 工作区 NTFS Capability SID ACL 控制（部分强制）。

### 3.4 子会话、PTC 脚本、MCP 与可执行配置文件保护

- **子智能体定界免审与不升权**：子智能体作为后台委派会话不弹出交互审批或提问框（`ask_user`），启动时锁定不高于父会话的沙箱模式（`MODE_RANK[child] <= MODE_RANK[parent]`，剥离父会话临时目录授权并继续执行 `tool.approval.pre` 决策钩子）——沙箱边界内的文件读写与受限命令直接执行，越界读写、显式提权（`require_escalated`）及受限沙箱下的外连网络/无头浏览器/非只读 MCP 调用均自动拒绝并由子智能体回禀父会话处理。
- **PTC 受限脚本**：`execute_script` 始终强制收窄为 `read-only` 且禁网（`network.mode = 'none'`）的沙箱子进程运行。
- **MCP 动态管理与工具门禁**：非只读外部 MCP 工具（`!readOnlyHint`）在默认 `askBeforeExec` 下走展示完整真实入参的标准审批确认，在 `read-only` 沙箱下直接拒绝；`manage_mcp` 的写操作仅允许顶层交互会话操作当前项目级配置，禁止子智能体及受限沙箱无人值守会话（如 Cron 定时任务）修改。
- **可执行配置文件防旁路篡改**：`apply_patch` 禁止直接改写 `.codingcode/mcp.yaml`（统一收口至 `manage_mcp`），并禁止子智能体或受限无人值守会话篡改 `.codingcode/hooks.yaml`。
- **定时自动化受限**：Cron 自动化任务仅允许配置为 `read-only` 或 `workspace-write` 模式。
