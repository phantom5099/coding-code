import { describe, it, expect, vi } from 'vitest';
import { Effect } from 'effect';
import { createTodoWriteTool } from '@codingcode/todo';
import {
  makeState,
  runAgentTurn,
  llmStream,
  pText,
  pToolCall,
  pEnd,
  todoEvents,
  type HarnessMocks,
} from '../helpers/agent-harness.js';

vi.mock('@codingcode/infra', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    loadConfig: () => ({
      maxSteps: 5,
      maxStopContinuations: 2,
      context: {
        compactionModel: '',
      },
      memory: {
        enabled: false,
        model: '',
        maxBytes: 16384,
        promptMaxBytes: 8192,
      },
    }),
  };
});

const PLAN_A = [
  { step: 'setup', status: 'pending' as const },
  { step: 'test', status: 'completed' as const },
];

const PLAN_B = [{ step: 'ship', status: 'in_progress' as const }];

function makeLlm(toolName: string, args: Record<string, unknown>) {
  let callCount = 0;
  const llm = {
    completeStream: vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        return llmStream(pToolCall('tc1', toolName, args), pEnd());
      }
      return llmStream(pText('done'), pEnd());
    }),
    modelInfo: { maxTokens: 1000 },
  } as any;
  return llm;
}

function makeLlmTwoTodoWrites() {
  let callCount = 0;
  const llm = {
    completeStream: vi.fn(() => {
      callCount++;
      if (callCount === 1) {
        return llmStream(
          pToolCall('tc1', 'todo_write', { plan: PLAN_A }),
          pToolCall('tc2', 'todo_write', { plan: PLAN_B }),
          pEnd()
        );
      }
      return llmStream(pText('done'), pEnd());
    }),
    modelInfo: { maxTokens: 1000 },
  } as any;
  return llm;
}

function makeExecutor(fallbackOutput: string) {
  return {
    executeBatch: (calls: any[], ctx: any, deps: any) =>
      Effect.forEach(calls, (c: any) =>
        Effect.gen(function* () {
          if (c.name === 'todo_write') {
            const out = yield* createTodoWriteTool(deps).execute(c.arguments, {
              session: { cwd: ctx.session.cwd, sessionId: ctx.session.sessionId },
              model: ctx.model,
            });
            return {
              status: 'ok' as const,
              id: c.id,
              name: c.name,
              output: typeof out === 'string' ? out : '',
            };
          }
          return {
            status: 'ok' as const,
            id: c.id,
            name: c.name,
            output: fallbackOutput,
          };
        })
      ),
  } as any;
}

describe('todo_write self-emitted todo_event', () => {
  it('should emit todo_event when todo_write is called', async () => {
    const mocks: HarnessMocks = {
      llm: makeLlm('todo_write', { plan: PLAN_A }),
      state: makeState({ sessionId: 'test-todo-sid', cwd: '/tmp' }),
      executor: makeExecutor('pending=1 completed=1 in_progress=0'),
    };

    const { events } = await runAgentTurn(mocks, { sessionId: 'test-todo-sid', cwd: '/tmp' });

    const emitted = todoEvents(events);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]!.todos).toEqual(PLAN_A);
  });

  it('should not emit todo_event when non-todo tools are called', async () => {
    const mocks: HarnessMocks = {
      llm: makeLlm('read_file', { path: 'a.txt' }),
      state: makeState({ sessionId: 'non-todo', cwd: '/tmp' }),
      executor: makeExecutor('file content'),
    };

    const { events } = await runAgentTurn(mocks, { sessionId: 'non-todo', cwd: '/tmp' });

    expect(todoEvents(events)).toHaveLength(0);
  });

  it('should emit each call own plan when a batch contains two todo_write calls', async () => {
    const mocks: HarnessMocks = {
      llm: makeLlmTwoTodoWrites(),
      state: makeState({ sessionId: 'test-todo-sid', cwd: '/tmp' }),
      executor: makeExecutor('ok'),
    };

    const { events } = await runAgentTurn(mocks, { sessionId: 'test-todo-sid', cwd: '/tmp' });

    const emitted = todoEvents(events);
    expect(emitted).toHaveLength(2);
    expect(emitted[0]!.todos).toEqual(PLAN_A);
    expect(emitted[1]!.todos).toEqual(PLAN_B);
  });
});
