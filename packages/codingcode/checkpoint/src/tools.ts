import { z } from 'zod';
import { Effect } from 'effect';
import type { Context } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool, type ToolDefinition } from '@codingcode/tool';
import { CheckpointService } from './port.js';

type CheckpointShape = Context.Tag.Service<typeof CheckpointService>;

const MAX_DIFF_CHARS = 32_000;

const workspaceDiffParams = z.object({
  turn_id: z
    .number()
    .int()
    .min(1)
    .optional()
    .describe('Optional turn ID to inspect diff against; omit for latest session checkpoint diff'),
});

export const createWorkspaceDiffTool = (checkpoint: CheckpointShape) =>
  defineTool({
    name: 'workspace_diff',
    concurrencySafe: true,
    compactable: true,
    approval: { action: 'file' },
    description:
      'Inspect uncommitted workspace file changes tracked by Shadow Git checkpoints for the current session or a specific turn.',
    parameters: workspaceDiffParams,
    execute: ({ turn_id }, ctx) =>
      Effect.gen(function* () {
        const cwd = ctx?.session?.cwd;
        const sessionId = ctx?.session?.sessionId;
        if (!cwd || !sessionId) {
          return yield* Effect.fail(
            new AgentError('SANDBOX_PATH_DENIED', 'workspace_diff requires an active session')
          );
        }
        const diffRes = yield* checkpoint.getCheckpointDiff({ cwd, sessionId }, turn_id);
        if (diffRes.files.length === 0) {
          return 'No workspace changes recorded against the checkpoint.';
        }

        const summary = diffRes.files
          .map((f) => `${f.status} ${f.path} (+${f.insertions} -${f.deletions})`)
          .join('\n');
        const patches = diffRes.files
          .map((f) => f.diff)
          .filter(Boolean)
          .join('\n\n');
        const clippedPatches =
          patches.length > MAX_DIFF_CHARS
            ? `${patches.slice(0, MAX_DIFF_CHARS)}\n... [diff truncated at ${MAX_DIFF_CHARS} chars]`
            : patches;

        return [
          `Turn: ${diffRes.turnId}`,
          `Changed files (${diffRes.files.length}):`,
          summary,
          '',
          clippedPatches,
        ]
          .filter(Boolean)
          .join('\n');
      }),
  });

export const createCheckpointTools = (
  checkpoint: CheckpointShape
): readonly ToolDefinition<any>[] => [createWorkspaceDiffTool(checkpoint)];

export const makeCheckpointTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  CheckpointService
> = Effect.gen(function* () {
  const checkpoint = yield* CheckpointService;
  return createCheckpointTools(checkpoint);
});
