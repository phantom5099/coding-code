# 权限审批与沙箱隔离指南

Coding Code 采用**审批决策链（Approval）**与**跨平台沙箱策略（Sandbox）**双重防线保护宿主系统与代码仓库。

---

## 1. 权限模式（`PermissionMode`）

权限模式可在全局 `~/.codingcode/config.yaml` 中设定默认值，也可在创建会话或会话运行间按会话动态切换：

| 模式 | 行为说明 | 适用场景 |
|---|---|---|
| `askBeforeExec`（默认） | 拦截高危操作；只读工具默认在 `read-only` 沙箱运行，写文件触发沙箱提权确认，命令执行、网络请求与子智能体派发需经用户确认 | 日常本地开发（推荐） |
| `bypass` | 仍拦截硬性高危操作并执行规则引擎，但自动放行常规工具确认，沙箱默认采用 `danger-full-access` | 受控环境下的连续自动化编码 |
| `unrestricted` | 跳过审批拦截与沙箱限制，直接全部放行 | 完全隔离的容器/虚拟机环境（慎用） |

---

## 2. 审批决策链

每次工具调用或沙箱提权请求按固定顺序通过以下阶段，任一阶段给出明确 `allow` / `deny` 即终止并通过 `tool.approval.post` 钩子发出审计轨迹（`layers`）：

| 顺序 | 阶段 | 决策逻辑 |
|---|---|---|
| 1 | **Unrestricted 短路** | 若会话处于 `unrestricted` 模式，直接放行 |
| 2 | **DangerousOperation 硬拦截** | 若工具操作命中硬性高危类别（目录逃逸 `workspace_escape`、破坏性递归删除 `destructive_delete`、权限篡改 `permission_change`、凭据访问 `credential_access`、远程脚本拉取执行 `remote_code_fetch`、`git reset --hard` / `clean` / `push --force` 等历史破坏 `repository_history_write`、系统配置修改 `system_configuration`），直接拒绝 |
| 3 | **RuleEngine 规则匹配** | 按优先级降序匹配已注册的 glob / regex 规则，命中则返回对应动作 |
| 4 | **Bypass 模式放行** | 若会话处于 `bypass` 模式，在此阶段直接放行 |
| 5 | **HookPreToolUse 钩子** | 触发 `tool.approval.pre` 决策钩子；返回 `deny` 或 `allow` 时直接采纳，否则继续 |
| 6 | **UserConfirmation 异步确认** | 若该操作未标记 `requiresConfirmation`，自动放行；否则向帧流投递 `approval_request` 事件并挂起当前调用，等待客户端通过审批接口回传 `'allow'` 或 `'deny'` |

---

## 3. 沙箱隔离策略（`SandboxPolicy`）

### 3.1 四级沙箱模式

| `SandboxMode` | 文件系统边界 | 网络策略 | OS 进程约束 |
|---|---|---|---|
| `read-only` | 仅允许读取工作区及系统只读路径，禁止写入 | 默认无网络（工具显式声明目标域名/端口时走 `allowlist`） | 启用强制隔离 |
| `workspace-write` | 允许写入工作区根路径与经审批的 `additionalWritableRoots` | 同上 | 启用强制隔离 |
| `danger-full-access` | 不设工作区写限制 | `unrestricted` | 关闭进程包裹 |
| `unrestricted` | 不设限制 | `unrestricted` | 关闭进程包裹 |

### 3.2 按需提权确认（Escalation）

在默认的 `askBeforeExec` 模式下，会话初始推导为 `read-only` 沙箱。当模型调用需要写工作区或访问额外目录的工具（如 `write_file`、`edit_file`）时：

1. `resolveSandboxPolicy` 自动生成从 `read-only` 升级至 `workspace-write`（含必要的额外可写目录）的提权请求；
2. 提权请求进入同一条审批决策链（动作类型为 `'sandbox'`），客户端收到确认卡片并批准后，工具才在升级后的受限策略下执行；
3. 在非 `askBeforeExec` / 非 `unrestricted` 模式下尝试写工作区之外的路径，直接拒绝。

### 3.3 跨平台进程隔离后端

当 `execute_command` 在 `read-only` 或 `workspace-write` 模式下执行时，底层由 `@codingcode/process-sandbox` 按宿主操作系统施加原生隔离：

- **Linux**：Bubblewrap（`bwrap`）挂载命名空间、PID 命名空间与网络命名空间隔离（完整强制）。
- **macOS**：Seatbelt（`sandbox-exec`）配置文件限制文件读写与网络访问（完整强制）。
- **Windows**：受限令牌（Restricted Token）+ 低完整性级别（Low Integrity Level）+ 工作区 NTFS Capability SID ACL 控制（部分强制）。

### 3.4 子会话与定时任务的沙箱约束

- **子智能体不升权**：子会话解析沙箱策略时强制校验 `MODE_RANK[child] <= MODE_RANK[parent]`，任何试图超越父会话沙箱等级的请求一律拒绝。
- **定时自动化受限**：Cron 自动化任务仅允许配置为 `read-only` 或 `workspace-write` 模式。
