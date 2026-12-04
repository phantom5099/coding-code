# 贡献指南

感谢关注 Coding Code！本文档说明本地开发环境准备、常用命令与贡献流程。

## 环境要求

- Node.js >= 22（与 `.github/workflows/pr-check.yml` 一致）
- pnpm（版本见根 `package.json` 的 `packageManager` 字段）

## 安装与运行

```bash
git clone https://github.com/phantom5099/coding-code.git
cd coding-code
pnpm install

# 启动核心 HTTP/SSE 服务
pnpm start

# 启动 Electron 桌面端开发模式
pnpm --filter @codingcode/desktop run dev
```

## 常用检查命令

```bash
pnpm run typecheck    # 全仓 TypeScript Project References 类型检查
pnpm run lint         # ESLint 检查
pnpm vitest run       # 单次运行全部测试
```

日常开发优先只运行受改动影响的目标包或单个测试文件（例如 `pnpm vitest run packages/codingcode/test/...`）。

## 架构与工程约定

- 全局架构与核心数据流见 [docs/architecture.md](docs/architecture.md)。
- 模块边界、依赖方向、测试判据与协作规范见根 [AGENTS.md](AGENTS.md) 以及 `packages/codingcode/AGENTS.md`、`packages/sdk/AGENTS.md`、`packages/desktop/AGENTS.md`。

## 提交 Pull Request

1. 从最新 `main` 创建功能或修复分支（例如 `feat/xxx`、`fix/xxx`、`docs/xxx`）。
2. 确保通过 `pnpm run typecheck`、`pnpm run lint` 及相关测试，不包含无关格式变更或临时调试文件。
3. 使用清晰的提交说明（推荐 Conventional Commits：`feat:`、`fix:`、`refactor:`、`docs:`、`test:`）。
4. 推送分支并创建 Pull Request，说明改动背景、核心决策与已执行的验证命令。

## 报告问题

请通过 [GitHub Issues](https://github.com/phantom5099/coding-code/issues) 提交复现步骤、预期行为与实际输出；安全漏洞请通过 [GitHub Security Advisories](https://github.com/phantom5099/coding-code/security/advisories/new) 私密报告。
