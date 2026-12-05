import { z } from 'zod';
import { Effect } from 'effect';
import type {
  CreateToolCatalogOptions,
  ToolCatalog,
  ToolDefinition,
  ToolExecCtx,
  ToolReturnValue,
} from './types.js';
import type { McpToolSpec } from '@codingcode/mcp';
import { AgentError } from '@codingcode/util';
import { ToolRegistry, describeToolDefinition } from './registry.js';

function specToDefinition(spec: McpToolSpec, deferLoading: boolean): ToolDefinition {
  return {
    name: `${spec.server}:${spec.name}`,
    description: `[MCP:${spec.server}] ${spec.description || spec.name}`,
    parameters: z.fromJSONSchema(spec.inputSchema),
    concurrencySafe: spec.readOnlyHint,
    compactable: true,
    deferLoading,
    approval: { action: 'mcp', requiresConfirmation: !spec.readOnlyHint },
    describeOperation: () => ({
      action: 'mcp',
      requiresConfirmation: !spec.readOnlyHint,
    }),
    execute: (args, ctx) => {
      if (!ctx?.sandboxPolicy) {
        return Effect.fail(
          new AgentError('SANDBOX_POLICY_DENIED', 'MCP tool requires a sandbox policy')
        );
      }
      if (ctx.sandboxPolicy.mode === 'read-only' && !spec.readOnlyHint) {
        return Effect.fail(
          new AgentError(
            'SANDBOX_POLICY_DENIED',
            'MCP tool is not read-only under the current sandbox'
          )
        );
      }
      return spec.execute(args as Record<string, unknown>);
    },
  };
}

export function createToolCatalog(
  definitions: readonly ToolDefinition<any, any>[] = [],
  mcpTools: McpToolSpec[] = [],
  opts?: CreateToolCatalogOptions
): ToolCatalog {
  const registry = new ToolRegistry();
  registry.register(...definitions);
  const deferMcp = Boolean(opts?.deferUnactivated) && mcpTools.length > 5;
  registry.register(...mcpTools.map((spec) => specToDefinition(spec, deferMcp)));

  const allowed = opts?.allowedTools;
  const hasToolSearch = Boolean(registry.get('tool_search', allowed));
  const deferUnactivated = Boolean(opts?.deferUnactivated) && hasToolSearch;
  const activated = opts?.activatedDeferred ?? new Set<string>();

  const computeVisibleTools = () => {
    const visible = registry.list(allowed);
    if (!deferUnactivated) return visible.map(describeToolDefinition);

    const deferredSummaries: string[] = [];
    const activeDefs: ToolDefinition<any, any>[] = [];
    for (const def of visible) {
      if (def.deferLoading && !activated.has(def.name) && def.name !== 'tool_search') {
        const brief = def.description.split('.')[0]?.trim() || def.name;
        deferredSummaries.push(`${def.name} (${brief})`);
      } else {
        activeDefs.push(def);
      }
    }

    return activeDefs.map((def) => {
      const desc = describeToolDefinition(def);
      if (def.name === 'tool_search' && deferredSummaries.length > 0) {
        return {
          ...desc,
          description: `${desc.description} Available deferred tools: ${deferredSummaries.join('; ')}`,
        };
      }
      return desc;
    });
  };

  const searchDeferred = (query: string) => {
    const q = query.trim().toLowerCase();
    const tokens = q.split(/\s+/).filter(Boolean);
    const candidates = registry.list(allowed).filter((d) => d.name !== 'tool_search');
    const matched = candidates
      .filter((d) => {
        if (!q || q === '*') return Boolean(d.deferLoading);
        const hay = `${d.name} ${d.description}`.toLowerCase();
        return tokens.some((tok) => hay.includes(tok));
      })
      .slice(0, 15);
    for (const m of matched) {
      activated.add(m.name);
    }
    return matched.map(describeToolDefinition);
  };

  return {
    get tools() {
      return computeVisibleTools();
    },
    lookup: (name) => {
      const definition = registry.get(name, allowed);
      if (!definition) return undefined;
      return {
        name: definition.name,
        concurrencySafe: definition.concurrencySafe ?? false,
        compactable: definition.compactable ?? false,
        includeInMemory: definition.includeInMemory ?? false,
        deferLoading: definition.deferLoading ?? false,
        approval: definition.approval ?? { action: 'other' },
        describeOperation:
          definition.describeOperation ?? (() => definition.approval ?? { action: 'other' }),
        parse: (args: unknown) =>
          (definition.parameters.parse(args) ?? {}) as Record<string, unknown>,
        execute: (args: unknown, ctx?: ToolExecCtx) =>
          definition.execute(args, ctx) as Effect.Effect<ToolReturnValue, AgentError>,
      };
    },
    searchDeferred,
  };
}
