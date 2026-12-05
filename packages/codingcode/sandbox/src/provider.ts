import { Effect } from 'effect';
import { AgentError } from '@codingcode/util';
import {
  ProcessSandboxError,
  confineProcess,
} from '@codingcode/process-sandbox';
import type { ConfinedCommand, SandboxPolicy } from './types.js';

export interface SandboxProvider {
  confine(
    argv: readonly string[],
    policy: SandboxPolicy
  ): Effect.Effect<ConfinedCommand, AgentError>;
}

export const localSandboxProvider: SandboxProvider = {
  confine: (argv, policy) => {
    if (
      policy.enforcement === 'disabled' ||
      policy.mode === 'danger-full-access' ||
      policy.mode === 'unrestricted'
    ) {
      return Effect.succeed({ argv: [...argv], enforcement: 'disabled', runner: 'none' });
    }

    const mode = policy.mode;
    return Effect.tryPromise({
      try: async (): Promise<ConfinedCommand> => {
        const confined = await confineProcess(argv, {
          mode,
          workspaceRoot: policy.workspaceRoot,
          additionalWritableRoots: policy.additionalWritableRoots,
          networkMode: policy.network.mode === 'none' ? 'none' : 'unrestricted',
          sessionId: policy.sessionId,
        });
        return {
          argv: confined.argv,
          ...(confined.env ? { env: confined.env } : {}),
          enforcement: confined.enforcement,
          runner: confined.runner,
          denialSignatures: confined.denialSignatures,
          ...(confined.cleanup ? { cleanup: confined.cleanup } : {}),
        };
      },
      catch: (error) => {
        if (error instanceof AgentError) return error;
        if (error instanceof ProcessSandboxError) {
          const code =
            error.code === 'SANDBOX_PREPARATION_FAILED'
              ? 'SANDBOX_PREPARATION_FAILED'
              : 'SANDBOX_UNAVAILABLE';
          return new AgentError(code, error.message, { cause: error });
        }
        return new AgentError('SANDBOX_UNAVAILABLE', String(error), { cause: error });
      },
    });
  },
};
