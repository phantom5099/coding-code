import { z } from 'zod';
import { dirname } from 'path';
import { Effect } from 'effect';
import type { Context } from 'effect';
import { AgentError, normalizePath, projectConfigScope } from '@codingcode/util';
import { defineTool, type ToolDefinition } from '@codingcode/tool';
import { SkillService } from './port.js';

type SkillShape = Context.Tag.Service<typeof SkillService>;

const useSkillParams = z.object({
  name: z
    .string()
    .min(1)
    .describe('Skill name from the available skills list in the environment prompt'),
});

export const createUseSkillTool = (svc: SkillShape) =>
  defineTool({
    name: 'use_skill',
    concurrencySafe: true,
    compactable: true,
    approval: { action: 'other' },
    description:
      'Load the full SKILL.md instructions and resource directory for a named skill available in the global or project scope.',
    parameters: useSkillParams,
    execute: ({ name }, ctx) =>
      Effect.gen(function* () {
        const cwd = ctx?.session?.cwd;
        if (!cwd) {
          return yield* Effect.fail(
            new AgentError('SANDBOX_PATH_DENIED', 'use_skill requires project path')
          );
        }
        const all = yield* svc.getAll(projectConfigScope(normalizePath(cwd)));
        const target = all.find((s) => s.name === name);
        if (!target) {
          const names = all.map((s) => s.name).join(', ') || '(none)';
          return yield* Effect.fail(
            new AgentError(
              'INVALID_INPUT',
              `Unknown skill "${name}". Available skills: ${names}`
            )
          );
        }
        const body = yield* svc.readContent(target.skillPath);
        const baseDir = target.skillPath.startsWith('builtin:')
          ? '(built-in)'
          : dirname(target.skillPath);
        return [
          `<skill name="${target.name}" path="${target.skillPath}" dir="${baseDir}">`,
          body.trim(),
          '</skill>',
        ].join('\n');
      }),
  });

export const createSkillTools = (svc: SkillShape): readonly ToolDefinition<any>[] => [
  createUseSkillTool(svc),
];

export const makeSkillTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  SkillService
> = Effect.gen(function* () {
  const svc = yield* SkillService;
  return createSkillTools(svc);
});
