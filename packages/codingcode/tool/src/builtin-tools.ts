import { z } from 'zod';
import { Effect } from 'effect';
import type { Context } from 'effect';
import { AgentError, normalizePath } from '@codingcode/util';
import { McpService } from '@codingcode/mcp';
import { createManageMcpTool, type ManageMcpDeps } from './manage-mcp.js';
import { ToolExecutorService, type ToolExecutorShape } from './port.js';
import { defineTool, type ToolDefinition } from './types.js';

export { createManageMcpTool, type ManageMcpDeps };

type McpShape = Context.Tag.Service<typeof McpService>;

export interface CoreMetaToolsDeps {
  readonly mcp: McpShape;
  readonly executor: Pick<ToolExecutorShape, 'activateTools' | 'searchAndActivateDeferred'>;
}

const toolSearchParams = z.object({
  query: z
    .string()
    .min(1)
    .describe('Keyword or tool name to search and activate deferred tools (use "*" to list all)'),
});

export const createToolSearchTool = (
  executor: Pick<ToolExecutorShape, 'searchAndActivateDeferred'>
) =>
  defineTool({
    name: 'tool_search',
    concurrencySafe: true,
    compactable: false,
    description:
      'Search and activate deferred tools by keyword so their full schemas become available on the next step.',
    parameters: toolSearchParams,
    execute: ({ query }, ctx) =>
      Effect.sync(() => {
        const sessionId = ctx?.session?.sessionId ?? '';
        const matches = executor.searchAndActivateDeferred(sessionId, query);
        if (matches.length === 0) {
          return `No deferred tools matched "${query}".`;
        }
        return [
          `Activated ${matches.length} tool(s):`,
          ...matches.map((m) => `- ${m.name}: ${m.description}`),
        ].join('\n');
      }),
  });

const listMcpResourcesParams = z.object({
  server: z.string().optional().describe('Optional MCP server name filter'),
});

export const createListMcpResourcesTool = (mcp: McpShape) =>
  defineTool({
    name: 'list_mcp_resources',
    concurrencySafe: true,
    compactable: true,
    deferLoading: true,
    description: 'List resources exposed by connected MCP servers for the current project.',
    parameters: listMcpResourcesParams,
    execute: ({ server }, ctx) =>
      Effect.gen(function* () {
        const rawCwd = ctx?.session?.cwd;
        if (!rawCwd) {
          return yield* Effect.fail(
            new AgentError('SANDBOX_PATH_DENIED', 'list_mcp_resources requires project path')
          );
        }
        const cwd = normalizePath(rawCwd);
        const resources = yield* mcp.listResources(cwd, server);
        if (resources.length === 0) {
          return server
            ? `No MCP resources found on server "${server}".`
            : 'No MCP resources available.';
        }
        return resources
          .map(
            (r) =>
              `- [${r.server}] ${r.uri} (${r.name}${r.mimeType ? `, ${r.mimeType}` : ''})${r.description ? `: ${r.description}` : ''}`
          )
          .join('\n');
      }),
  });

const readMcpResourceParams = z.object({
  server: z.string().min(1).describe('MCP server name'),
  uri: z.string().min(1).describe('Resource URI to read'),
});

export const createReadMcpResourceTool = (mcp: McpShape) =>
  defineTool({
    name: 'read_mcp_resource',
    concurrencySafe: true,
    compactable: true,
    deferLoading: true,
    description:
      'Read text or binary content of a specific resource URI from a connected MCP server.',
    parameters: readMcpResourceParams,
    execute: ({ server, uri }, ctx) =>
      Effect.gen(function* () {
        const rawCwd = ctx?.session?.cwd;
        if (!rawCwd) {
          return yield* Effect.fail(
            new AgentError('SANDBOX_PATH_DENIED', 'read_mcp_resource requires project path')
          );
        }
        const cwd = normalizePath(rawCwd);
        return yield* mcp.readResource(cwd, server, uri);
      }),
  });

export const createCoreMetaTools = ({
  mcp,
  executor,
}: CoreMetaToolsDeps): readonly ToolDefinition<any>[] => [
  createToolSearchTool(executor),
  createManageMcpTool({ mcp, executor }),
  createListMcpResourcesTool(mcp),
  createReadMcpResourceTool(mcp),
];

export const makeCoreMetaTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  McpService | ToolExecutorService
> = Effect.gen(function* () {
  const mcp = yield* McpService;
  const executor = yield* ToolExecutorService;
  return createCoreMetaTools({ mcp, executor });
});
