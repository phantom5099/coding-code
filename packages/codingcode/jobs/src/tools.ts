import { z } from 'zod';
import { Effect } from 'effect';
import type { Context } from 'effect';
import { AgentError } from '@codingcode/util';
import { defineTool, type ToolDefinition } from '@codingcode/tool';
import { JobRegistryService } from './port.js';
import type { JobSummary } from './types.js';

type JobRegistryShape = Context.Tag.Service<typeof JobRegistryService>;

function formatJobHeader(summary: JobSummary, waitReason?: string, droppedBytes = 0): string {
  const parts = [
    `Job: ${summary.jobId}`,
    `Status: ${summary.status}${summary.exitCode !== null ? ` (exit code: ${summary.exitCode})` : ''}`,
    `Command: ${summary.command}`,
    `Unread remaining: ${summary.unreadBytes} bytes (total: ${summary.totalBytes} bytes)`,
  ];
  if (waitReason) parts.push(`Wait outcome: ${waitReason}`);
  if (droppedBytes > 0) {
    parts.push(
      `Dropped from ring buffer: ${droppedBytes} bytes${summary.overflowLogPath ? ` (full log: ${summary.overflowLogPath})` : ''}`
    );
  }
  return parts.join('\n');
}

const jobOutputParams = z.object({
  job_id: z.string().min(1).describe('Background job ID returned by execute_command'),
  wait: z
    .boolean()
    .default(false)
    .describe('Block until the job finishes, timeout expires, or user sends a steer message'),
  timeout_ms: z
    .number()
    .int()
    .min(100)
    .max(300_000)
    .default(30_000)
    .describe('Maximum milliseconds to wait when wait is true'),
  max_bytes: z
    .number()
    .int()
    .min(256)
    .max(262_144)
    .default(65_536)
    .describe('Maximum unread UTF-8 bytes to read from the job cursor'),
});

export const createJobOutputTool = (registry: JobRegistryShape) =>
  defineTool({
    name: 'job_output',
    concurrencySafe: true,
    compactable: true,
    approval: { action: 'other' },
    description:
      'Read incremental unread output from a background job cursor, optionally waiting for settlement or user steer.',
    parameters: jobOutputParams,
    execute: ({ job_id, wait, timeout_ms, max_bytes }, ctx) =>
      Effect.gen(function* () {
        const ownerSessionId = ctx?.session?.sessionId;
        if (!ownerSessionId) {
          return yield* Effect.fail(
            new AgentError('TOOL_EXECUTION_FAILED', 'job_output requires an active session')
          );
        }
        const res = yield* registry.readOutput(ownerSessionId, job_id, {
          wait,
          timeoutMs: timeout_ms,
          maxBytes: max_bytes,
          signal: ctx?.signal,
        });
        const header = formatJobHeader(res.summary, res.waitReason, res.droppedBytes);
        return res.output
          ? `${header}\n\nOutput:\n${res.output}`
          : `${header}\n\n(no new unread output)`;
      }),
  });

const jobListParams = z.object({});

export const createJobListTool = (registry: JobRegistryShape) =>
  defineTool({
    name: 'job_list',
    concurrencySafe: true,
    compactable: true,
    approval: { action: 'other' },
    description: 'List background jobs owned by the current session and their status.',
    parameters: jobListParams,
    execute: (_args, ctx) =>
      Effect.gen(function* () {
        const ownerSessionId = ctx?.session?.sessionId;
        if (!ownerSessionId) {
          return yield* Effect.fail(
            new AgentError('TOOL_EXECUTION_FAILED', 'job_list requires an active session')
          );
        }
        const items = yield* registry.list(ownerSessionId);
        if (items.length === 0) return 'No background jobs in this session.';
        return items
          .map(
            (j) =>
              `- ${j.jobId} [${j.status}${j.exitCode !== null ? `, code=${j.exitCode}` : ''}] unread=${j.unreadBytes}B total=${j.totalBytes}B cmd=${JSON.stringify(j.command)}`
          )
          .join('\n');
      }),
  });

const jobKillParams = z.object({
  job_id: z.string().min(1).describe('Background job ID to terminate'),
});

export const createJobKillTool = (registry: JobRegistryShape) =>
  defineTool({
    name: 'job_kill',
    concurrencySafe: false,
    compactable: false,
    approval: { action: 'exec', requiresConfirmation: false },
    description: 'Terminate a running background job owned by the current session.',
    parameters: jobKillParams,
    execute: ({ job_id }, ctx) =>
      Effect.gen(function* () {
        const ownerSessionId = ctx?.session?.sessionId;
        if (!ownerSessionId) {
          return yield* Effect.fail(
            new AgentError('TOOL_EXECUTION_FAILED', 'job_kill requires an active session')
          );
        }
        const summary = yield* registry.kill(ownerSessionId, job_id);
        return `Terminated ${summary.jobId} (status: ${summary.status}).`;
      }),
  });

export const createJobsTools = (registry: JobRegistryShape): readonly ToolDefinition<any>[] => [
  createJobOutputTool(registry),
  createJobListTool(registry),
  createJobKillTool(registry),
];

export const makeJobsTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  JobRegistryService
> = Effect.gen(function* () {
  const registry = yield* JobRegistryService;
  return createJobsTools(registry);
});
