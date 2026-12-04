# AGENTS.md — packages/sdk（HTTP/SSE 客户端契约）

> 覆盖 `packages/sdk/`（`@codingcode/sdk`）。上位规则见根 [AGENTS.md](../../AGENTS.md)。

---

## 1. 职责与目录

`@codingcode/sdk` 是桌面端与外部 TypeScript 调用方访问核心 HTTP/SSE 服务的唯一客户端包。

| 文件 / 目录 | 职责 |
|---|---|
| `src/index.ts` | 包唯一公开入口：导出 `createHttpClients`、`ApiError`、纯媒体辅助函数、Hook 点位常量与全部契约类型 |
| `src/contracts.ts` | 六个分域客户端接口定义：`AgentRuntimeClient`、`SessionClient`、`ModelClient`、`SettingsClient`、`AutomationClient`、`TranscriptionClient` |
| `src/protocol.ts` / `dto.ts` / `types.ts` | 从核心拥有者包（`@codingcode/sink`、`@codingcode/http`、`@codingcode/session`、`@codingcode/transcription` 等）聚合 `export type` |
| `src/decode.ts` | 入站 SSE 帧信封与载荷的运行时结构校验解码器 |
| `src/sse.ts` / `src/error.ts` | SSE 字节流解析器与统一 `ApiError` |
| `src/http/` | 六个分域客户端的 `fetch` + SSE 具体实现 |
| `test/` | 契约、SSE 解码与会话接口测试 |

---

## 2. 硬边界与不变量

1. **保持渲染进程纯净（零重运行时依赖）**：严禁引入 `effect`、`@effect/*`、Node 文件系统/子进程模块或核心包的服务端运行时实现，确保 Electron 渲染进程与普通前端打包器可直接消费。除 `@codingcode/util/media` 与 `@codingcode/hook/types` 这类零依赖纯模块外，对 `@codingcode/*` 的引用一律使用 `import type` / `export type`。
2. **协议与实体零复制**：帧类型、会话条目、检查点 Diff、MCP/Hook/Automation 配置类型一律从对应的 `@codingcode/*` 拥有者包重导出，禁止在 SDK 中复制手写第二份接口定义（仅核心层不存在的纯 HTTP 响应包装类型允许留在 `src/contracts.ts`）。
3. **运行时解码与编译期类型锁死**：`src/decode.ts` 校验外部网络字节流时，合法枚举集合必须用 `satisfies readonly ...` 与核心权威联合类型绑定，确保服务端增删帧类型或枚举值时在 `tsc -b` 阶段直接报错，杜绝静默漂移。
4. **新增端点同步完整链路**：服务端 `packages/codingcode/http` 新增或修改对外接口时，同步更新 `src/contracts.ts`、`src/http/*` 与必要的重导出类型。

---

## 3. 验证命令

```bash
pnpm vitest run packages/sdk
pnpm run typecheck
```
