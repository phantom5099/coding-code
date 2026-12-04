import { expect, it, describe, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, rmSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { Effect, Either, Layer, ManagedRuntime } from 'effect';
import { AgentLayer, AgentService } from '@codingcode/agent';
import { SessionLayer } from '@codingcode/session';
import type { FrameBody } from '@codingcode/sink';
import { AgentError, normalizePath } from '@codingcode/util';
import {
  makeState,
  makeAgentLayer,
  runAgentTurn,
  llmStream,
  pText,
  pToolCall,
  pEnd,
  endOf,
  endReason,
} from '../helpers/agent-harness.js';
import { incomingText } from '../helpers/parts.js';
import { useTempProjectBase } from '../helpers/project-base.js';

const projectBase = useTempProjectBase('codingcode-loop-opts-');

let currentConfig = {
  maxSteps: 5,
  maxStopContinuations: 2,
  context: {
    compactionModel: '',
  },
  memory: {
    enabled: false,
    model: '',
    promptMaxBytes: 8192,
  },
};

vi.mock('@codingcode/infra', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  return {
    ...actual,
    loadConfig: () => currentConfig,
  };
});

const mockState = makeState({
  sessionId: 'test-sid',
  cwd: '/tmp',
  title: 'test',
  currentTurnId: 3,
});

function makeCapturingLlm(opts: { content?: string } = {}) {
  return {
    completeStream: vi.fn(() => llmStream(pText(opts.content ?? 'Done'), pEnd())),
    modelInfo: { maxTokens: 1000 },
  } as any;
}

function startTurnIdOf(events: readonly FrameBody[]): number | undefined {
  const start = events.find(
    (b): b is Extract<FrameBody, { family: 'transition' }> =>
      b.family === 'transition' && b.transition.to === 'start'
  );
  return start && start.transition.to === 'start' ? start.transition.turnId : undefined;
}

describe('agent runTurn loop options', () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = join(projectBase.dir, randomUUID());
    mkdirSync(projectDir, { recursive: true });
    currentConfig = {
      maxSteps: 5,
      maxStopContinuations: 2,
      context: { compactionModel: '' },
      memory: { enabled: false, model: '', promptMaxBytes: 8192 },
    };
  });

  afterEach(() => {
    rmSync(projectDir, { recursive: true, force: true });
  });

  it('emits a single agent.turn.start and agent.turn.end per turn with turnId matching persisted turns and start frames', async () => {
    const turnStartCalls: unknown[] = [];
    const turnEndCalls: unknown[] = [];
    const hooks = {
      emit: vi.fn((point: string, payload: unknown) => {
        if (point === 'agent.turn.start') turnStartCalls.push(payload);
        if (point === 'agent.turn.end') turnEndCalls.push(payload);
        return Effect.succeed(undefined);
      }),
      emitDecision: vi.fn(() => Effect.succeed(null)),
    } as any;

    const first = await runAgentTurn(
      { llm: makeCapturingLlm(), sessionLayer: SessionLayer, hooks },
      { cwd: projectDir, permissionMode: 'askBeforeExec' }
    );
    const second = await runAgentTurn(
      { llm: makeCapturingLlm(), sessionLayer: SessionLayer, hooks },
      { sessionId: first.sessionId, cwd: projectDir }
    );

    const expectedPath = normalizePath(projectDir);
    expect(startTurnIdOf(first.events)).toBe(1);
    expect(startTurnIdOf(second.events)).toBe(2);
    expect(turnStartCalls).toEqual([
      { sessionId: first.sessionId, turnId: 1, projectPath: expectedPath },
      { sessionId: first.sessionId, turnId: 2, projectPath: expectedPath },
    ]);
    expect(turnEndCalls).toEqual([
      { sessionId: first.sessionId, turnId: 1, status: 'done', projectPath: expectedPath },
      { sessionId: first.sessionId, turnId: 2, status: 'done', projectPath: expectedPath },
    ]);
  });

  it('should not end with done when a pre-aborted signal is passed', async () => {
    const controller = new AbortController();
    controller.abort();

    const llm = makeCapturingLlm({ content: 'Response' });
    const { events } = await runAgentTurn(
      { llm, state: mockState },
      { sessionId: 'test-sid', cwd: '/tmp', signal: controller.signal }
    );

    expect(endReason(events)).not.toBe('done');
  });

  it('does not emit agent.turn.start when turn.claim rejects a concurrent turn with TURN_CONFLICT', async () => {
    let arrived = 0;
    let releaseBoth!: () => void;
    const bothLoaded = new Promise<void>((resolve) => {
      releaseBoth = resolve;
    });

    const turnStartCalls: unknown[] = [];
    const hooks = {
      emit: vi.fn((point: string, payload: unknown) => {
        if (point === 'agent.turn.start') turnStartCalls.push(payload);
        return Effect.succeed(undefined);
      }),
      emitDecision: vi.fn(() => Effect.succeed(null)),
    } as any;

    const services = makeAgentLayer({
      llm: makeCapturingLlm(),
      state: mockState,
      hooks,
      session: {
        load: (locator) =>
          Effect.promise(async () => {
            arrived += 1;
            if (arrived === 2) releaseBoth();
            await bothLoaded;
            return { ...mockState, sessionId: locator.sessionId, currentTurnId: 3 };
          }),
        recordUser: (s) =>
          Effect.sync(() => {
            s.currentTurnId += 1;
            return { turnId: s.currentTurnId };
          }),
      },
    });
    const rt = ManagedRuntime.make(
      Layer.mergeAll(services, AgentLayer.pipe(Layer.provide(services)))
    );

    try {
      const callOnce = () =>
        rt.runPromise(
          Effect.either(
            Effect.gen(function* () {
              const agent = yield* AgentService;
              return yield* agent.runTurn(incomingText('race'), {
                sessionId: 'conflict-sid',
                cwd: '/tmp',
                model: 'test-model',
              });
            })
          )
        );

      const outcomes = await Promise.all([callOnce(), callOnce()]);
      const rights = outcomes.filter(Either.isRight);
      const lefts = outcomes.filter(Either.isLeft);

      expect(rights).toHaveLength(1);
      expect(lefts).toHaveLength(1);
      expect(lefts[0]!.left).toBeInstanceOf(AgentError);
      expect(lefts[0]!.left.code).toBe('TURN_CONFLICT');

      const won = rights[0]!.right;
      if (won.kind !== 'turn') throw new Error('expected turn');
      const winnerFrames: FrameBody[] = [];
      for await (const frame of won.stream) {
        winnerFrames.push(frame);
      }
      expect(startTurnIdOf(winnerFrames)).toBe(4);
      expect(turnStartCalls).toEqual([
        { sessionId: 'conflict-sid', turnId: 4, projectPath: '/tmp' },
      ]);
    } finally {
      await rt.dispose();
    }
  });

  it('applies updated maxSteps on the next turn without rebuilding AgentLayer', async () => {
    let stepCalls = 0;
    const llm = {
      completeStream: vi.fn(() => {
        stepCalls += 1;
        if (stepCalls === 1) {
          return llmStream(pToolCall('tc1', 'read_file', { path: 'a.ts' }), pEnd());
        }
        return llmStream(pText('finished'), pEnd());
      }),
      modelInfo: { maxTokens: 1000 },
    } as any;

    const services = makeAgentLayer({ llm, state: mockState });
    const rt = ManagedRuntime.make(
      Layer.mergeAll(services, AgentLayer.pipe(Layer.provide(services)))
    );

    try {
      const executeTurn = async (sessionId: string) => {
        const res = await rt.runPromise(
          Effect.gen(function* () {
            const agent = yield* AgentService;
            return yield* agent.runTurn(incomingText('go'), {
              sessionId,
              cwd: '/tmp',
              model: 'test-model',
            });
          })
        );
        if (res.kind !== 'turn') throw new Error('expected turn');
        const frames = [];
        for await (const f of res.stream) frames.push(f);
        return frames;
      };

      currentConfig = { ...currentConfig, maxSteps: 1 };
      stepCalls = 0;
      const firstFrames = await executeTurn('sid-step-1');
      expect(endReason(firstFrames)).toBe('maxSteps');

      currentConfig = { ...currentConfig, maxSteps: 2 };
      stepCalls = 0;
      const secondFrames = await executeTurn('sid-step-2');
      expect(endReason(secondFrames)).toBe('done');
    } finally {
      await rt.dispose();
    }
  });

  it('applies updated maxStopContinuations on the next turn without rebuilding AgentLayer', async () => {
    let remainingContinues = 1;
    const hooks = {
      emit: vi.fn(() => Effect.succeed(undefined)),
      emitDecision: vi.fn((point: string) => {
        if (point === 'agent.turn.stop' && remainingContinues > 0) {
          remainingContinues -= 1;
          return Effect.succeed({ decision: 'continue', injection: 'keep going' });
        }
        return Effect.succeed(null);
      }),
    } as any;

    const services = makeAgentLayer({
      llm: makeCapturingLlm({ content: 'ok' }),
      state: mockState,
      hooks,
    });
    const rt = ManagedRuntime.make(
      Layer.mergeAll(services, AgentLayer.pipe(Layer.provide(services)))
    );

    try {
      const executeTurn = async (sessionId: string) => {
        const res = await rt.runPromise(
          Effect.gen(function* () {
            const agent = yield* AgentService;
            return yield* agent.runTurn(incomingText('go'), {
              sessionId,
              cwd: '/tmp',
              model: 'test-model',
            });
          })
        );
        if (res.kind !== 'turn') throw new Error('expected turn');
        const frames = [];
        for await (const f of res.stream) frames.push(f);
        return frames;
      };

      currentConfig = { ...currentConfig, maxStopContinuations: 0 };
      remainingContinues = 1;
      const firstEnd = endOf(await executeTurn('sid-stop-1'));
      expect(firstEnd?.reason).toBe('error');
      if (firstEnd?.reason === 'error') {
        expect(firstEnd.error.code).toBe('AGENT_LOOP_DETECTED');
      }

      currentConfig = { ...currentConfig, maxStopContinuations: 1 };
      remainingContinues = 1;
      const secondFrames = await executeTurn('sid-stop-2');
      expect(endReason(secondFrames)).toBe('done');
    } finally {
      await rt.dispose();
    }
  });
});
