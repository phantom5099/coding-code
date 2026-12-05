import { z } from 'zod';
import { Layer } from 'effect';
import type { ToolDescription } from '@codingcode/model';
import type { ToolDefinition } from './types.js';
import { ToolRegistryService } from './port.js';
import { enforceClosedSchema, isStrictJsonSchema } from './utils/canonicalize-schema.js';

export function describeToolDefinition(tool: ToolDefinition<any>): ToolDescription {
  const schema = enforceClosedSchema(z.toJSONSchema(tool.parameters)) as Record<string, unknown>;
  const strict = isStrictJsonSchema(schema);
  return {
    name: tool.name,
    description: tool.description,
    parameters: schema,
    ...(strict ? { strict: true } : {}),
  };
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition<any>>();

  register(...definitions: ToolDefinition<any>[]): void {
    for (const definition of definitions) {
      if (this.tools.has(definition.name)) {
        throw new Error(`Tool already registered: ${definition.name}`);
      }
      this.tools.set(definition.name, definition);
    }
  }

  get(name: string, allowedTools?: ReadonlySet<string>): ToolDefinition<any> | undefined {
    if (allowedTools && !allowedTools.has(name)) return undefined;
    return this.tools.get(name);
  }

  list(allowedTools?: ReadonlySet<string>): ToolDefinition<any>[] {
    return Array.from(this.tools.values()).filter(
      (tool) => !allowedTools || allowedTools.has(tool.name)
    );
  }

  describe(allowedTools?: ReadonlySet<string>): ToolDescription[] {
    return this.list(allowedTools).map(describeToolDefinition);
  }
}

export const ToolRegistryLayer: Layer.Layer<ToolRegistryService> = Layer.sync(
  ToolRegistryService,
  () => new ToolRegistry()
);

export const makeToolRegistryLayer = (
  definitions: readonly ToolDefinition<any>[] = []
): Layer.Layer<ToolRegistryService> =>
  Layer.sync(ToolRegistryService, () => {
    const registry = new ToolRegistry();
    registry.register(...definitions);
    return registry;
  });
