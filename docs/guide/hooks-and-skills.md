# 钩子与技能指南

Coding Code 提供两套轻量扩展机制：**钩子（Hooks）**用于在回合、审批、工具与子智能体生命周期节点注入外部脚本逻辑；**技能（Skills）**用于按需装载领域任务说明包。

---

## 1. 钩子系统（Hooks）

钩子通过全局 `~/.codingcode/hooks.yaml` 与项目级 `<project>/.codingcode/hooks.yaml` 声明，以独立子进程运行。

### 1.1 12 个钩子点

每个钩子点分为两类用途：
- **`observer`（观察型）**：异步通知外部脚本，忽略子进程标准输出与非零退出码，单个脚本失败不影响主流程。
- **`decision`（决策型）**：同步等待子进程结束并解析标准输出 JSON，按钩子点职责参与审批放行/拦截、子智能体派发拦截或回合停止续行（同一钩子点多个脚本按 `priority` 升序执行，取首个非 `null` 决策）。

| 分类 | 钩子点 (`point`) | 触发时机 | 有效类型 (`type`) |
|---|---|---|---|
| 工具与审批 | `tool.approval.pre` | 审批链内、询问用户之前 | `decision`（消费 `allow` / `deny` 及 `reason`；其余值继续后续审批层） |
| 工具与审批 | `tool.approval.post` | 审批链得出最终结论后（含命中层级轨迹） | `observer` |
| 工具与审批 | `tool.execute.before` | 工具通过审批、即将执行前 | `observer` |
| 工具与审批 | `tool.execute.after` | 工具执行成功后（附带耗时与结果） | `observer` |
| 工具与审批 | `tool.execute.error` | 工具执行抛错后 | `observer` |
| 回合生命周期 | `agent.turn.start` | 回合开始执行前（附 `sessionId` 与 `turnId`） | `observer` |
| 回合生命周期 | `agent.step.before` | 每个推理 step 开始前 | `decision`（同步等待脚本完成，当前不消费返回字段） |
| 回合生命周期 | `agent.turn.stop` | 模型本步未调用工具、准备结束回合时 | `decision`（返回 `continue` + `injection` 可驱动续行） |
| 回合生命周期 | `agent.turn.end` | 回合进入终态后（附终态状态） | `observer` |
| 子智能体 | `agent.subagent.spawn.before` | 派生或恢复子智能体前 | `decision`（返回 `deny` + `reason` 可阻止派发或恢复） |
| 子智能体 | `agent.subagent.spawn.after` | 子智能体成功启动后 | `observer` |
| 子智能体 | `agent.subagent.complete` | 子智能体终态投递完成后 | `observer` |

### 1.2 配置文件与跨层合并

项目级 `<project>/.codingcode/hooks.yaml` 与全局 `~/.codingcode/hooks.yaml` 按 `name` 对齐做**字段级合并**：项目层只需声明要覆盖的字段即可继承全局其余配置。例如在某个仓库单独关闭一条全局钩子：

```yaml
hooks:
  - name: global-audit
    enabled: false
```

完整配置字段：

| 字段 | 必填 | 默认值 | 说明 |
|---|---|---|---|
| `name` | 是 | — | 钩子唯一名称，用于跨层合并与启停控制 |
| `point` | 是 | — | 上表 12 个钩子点之一 |
| `type` | 是 | — | `'observer'` 或 `'decision'` |
| `command` | 是 | — | 可执行程序名或路径 |
| `args` | 否 | `[]` | 命令行参数列表 |
| `env` | 否 | `{}` | 叠加在当前进程环境变量之上的键值表 |
| `priority` | 否 | `0` | 执行优先级，**数值越小越先执行** |
| `enabled` | 否 | `true` | 缺省为启用，设为 `false` 禁用 |
| `description` | 否 | — | 用途说明 |

> 注意：`hooks.yaml` 中的字符串不自动展开 `${VAR}`（子进程继承宿主环境变量与 `env` 字段，可在脚本内直接读 `process.env`）。

### 1.3 子进程输入输出协议

- **输入（stdin）**：引擎将事件载荷序列化为 JSON 写入子进程 `stdin` 并关闭流（所有载荷均携带 `projectPath`）。
- **输出（stdout，仅 `type: decision`）**：脚本向 `stdout` 输出合法 JSON 对象（不输出、超时 30 秒、非零退出码或 JSON 解析失败一律视为 `null` 不干预）：

```json
{
  "decision": "allow | deny | continue",
  "reason": "拒绝原因说明（用于 tool.approval.pre 与 agent.subagent.spawn.before）",
  "injection": "在 agent.turn.stop 返回 continue 时写入会话的系统续行提示"
}
```

### 1.4 示例：回合停止前强制提醒未完成事项

```yaml
# .codingcode/hooks.yaml
hooks:
  - name: check-before-stop
    point: agent.turn.stop
    type: decision
    command: node
    args: ["./scripts/stop-guard.mjs"]
```

```javascript
// scripts/stop-guard.mjs
let raw = '';
process.stdin.on('data', (chunk) => (raw += chunk));
process.stdin.on('end', () => {
  if (process.env.REQUIRE_VERIFY === '1') {
    process.stdout.write(
      JSON.stringify({ decision: 'continue', injection: '请先确认类型检查通过再结束本轮。' })
    );
  }
});
```

---

## 2. 技能系统（Skills）

技能是包含 `SKILL.md` 的说明包，采用**目录发现仅暴露名称与简介摘要、按需选用时才加载完整正文**的设计，避免无关长文档常驻占用上下文窗口。

### 2.1 技能来源与优先级

| 级别 | 路径 / 标识 | 说明 |
|---|---|---|
| 内置技能 | `builtin:automation` 等内置条目 | 随核心引擎内置发布（如指导管理 `~/.codingcode/automations.yaml` 的 `automation` 技能）；若用户定义了同名技能则自动让位给用户版本 |
| 全局技能 | `~/.codingcode/skills/<skill-dir>/SKILL.md` | 所有项目可用 |
| 项目技能 | `<project>/.codingcode/skills/<skill-dir>/SKILL.md` | 仅当前项目可用 |

### 2.2 `SKILL.md` 编写格式

通过顶部 YAML front matter 提供 `name` 与 `description`（缺省时 `name` 回退为文件夹名）：

```markdown
---
name: api-contract-check
description: 修改后端 HTTP 路由或 DTO 时核对 SDK 与桌面端契约同步的步骤清单
---

# API 契约核对流程

执行接口变更时按顺序完成：

1. 检查 `packages/codingcode/http` 的路由与响应结构。
2. 同步 `packages/sdk/src/contracts.ts` 与 `decode.ts`。
3. 运行 `pnpm run typecheck` 与 `pnpm vitest run packages/sdk`。
```

### 2.3 两种装载路径

1. **模型按需调用 `use_skill`**：扫描技能目录时只解析 `name` 与单行 `description` 摘要写入环境提示块；当任务命中某项技能领域时，模型主动调用 `use_skill({ name })` 获取对应 `SKILL.md` 的完整正文与资源目录路径，随后可再用 `read_file` 读取同目录下的附属参考文件。
2. **用户 / SDK 显式附带**：当用户在桌面端显式勾选某项技能，或通过 SDK `submitInput` 的 `options.skills` 传入技能引用时，服务端直接读取 `SKILL.md` 全文组装为 `<skill>` 系统事件写入当前会话。

也可通过 HTTP `GET /api/settings/skills?cwd=<project>` 或 SDK `clients.settings.listSkills({ cwd })` 查询当前工作区可用技能列表（含内置、全局与项目级技能）。
