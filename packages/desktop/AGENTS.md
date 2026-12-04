# AGENTS.md — packages/desktop（Electron 桌面端）

> 覆盖 `packages/desktop/`（`@codingcode/desktop`）。上位规则见根 [AGENTS.md](../../AGENTS.md)。

---

## 1. 技术栈与目录结构

基于 Electron + `electron-vite` + React 19 + Zustand + Tailwind CSS v4 构建，严格拆分为三块代码域：

| 路径 | 运行环境 | 职责 |
|---|---|---|
| `electron/main.ts`、`electron/core/`、`electron/ipc/` | Electron 主进程（Node） | 拉起核心后端并读取 `CODINGCODE_SERVER_READY:<port>`、窗口生命周期、原生对话框/文件系统/Git IPC 服务 |
| `electron/preload.ts` | Preload 隔离桥 | 通过 `contextBridge` 向渲染进程暴露最小受控桌面能力 |
| `shared/` | 主进程 + 渲染进程共享 | IPC 通道名与请求/响应类型（`ipc.ts`）、跨进程纯数据结构（`parts.ts`、`types.ts`） |
| `src/agent/` | 渲染进程（React） | 会话工作台、语音听写录入、模型与权限模式切换栏、流式消息与工具调用展示、任务进度栏、审批确认与 `ask_user` 卡片、Diff 回滚视图、定时自动化面板 |
| `src/settings/` | 渲染进程（React） | 全局与项目设置页：外观主题、Agent 执行参数、语音输入、MCP、Hook、Skill 与长期记忆管理面板 |
| `src/stores/`、`src/hooks/`、`src/lib/`、`src/shared/`、`src/styles/` | 渲染进程（React） | Zustand 状态管理、自定义 Hook、前端纯工具、通用 UI 组件与全局样式 |
| `test/` | Vitest（jsdom） | 桌面端状态与组件行为测试 |

---

## 2. 硬边界与编写约定

1. **三进程依赖隔离**：
   - `src/`（渲染进程）严禁导入 `electron`、`node:*`、`simple-git` 或 `packages/codingcode/*` 服务端包。
   - 核心引擎的一切会话、流式推理、配置、MCP/Hook/Skill 与自动化操作，一律通过 `@codingcode/sdk` 调用。
   - 本地目录选择、系统原生能力与工作区 Git 状态操作，一律经 `preload.ts` 暴露的 IPC 接口调用。
2. **IPC 契约先行**：新增主进程与渲染进程通信能力时，先在 `shared/ipc.ts` 定义通道与参数/返回类型，再同步实现 `electron/ipc/` 处理器与 `electron/preload.ts` 桥接，不在页面里使用未类型化的通道字面量。
3. **不在前端拼装服务端协议副本**：流式帧、回合折叠结构（`UITurn` / `UITurnItem`）、审批与提问载荷全部直接 `import type` 自 `@codingcode/sdk`。
4. **性能与流式渲染纪律**：流式 `text_delta` / `reasoning_delta` 高频到达时，状态更新须限制在当前活跃会话局部视图，避免触发侧边栏会话列表或无关面板整树重渲染。

---

## 3. 验证命令

```bash
pnpm --filter @codingcode/desktop run typecheck
pnpm --filter @codingcode/desktop test
pnpm --filter @codingcode/desktop run build   # 验证 main / preload / renderer 三端构建
```
