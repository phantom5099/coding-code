import { realpath } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { AgentError, normalizePath } from '@codingcode/util';
import type { FileTarget, SandboxPolicy } from './types.js';

export function isPathWithin(root: string, target: string): boolean {
  const normRoot = normalizePath(resolve(root));
  const normTarget = normalizePath(resolve(target));
  const rel = relative(normRoot, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
}

async function canonicalTarget(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch {
    const missing: string[] = [];
    let current = path;
    while (true) {
      try {
        const existing = await realpath(current);
        return resolve(existing, ...missing.reverse());
      } catch {
        const parent = dirname(current);
        if (parent === current)
          throw new AgentError('SANDBOX_PATH_DENIED', `Path cannot be resolved: ${path}`);
        missing.push(current.slice(parent.length + 1));
        current = parent;
      }
    }
  }
}

export async function resolveFileTarget(
  policy: SandboxPolicy,
  target: FileTarget
): Promise<string> {
  const { path: input, operation } = target;
  if (!input || input.includes('\0'))
    throw new AgentError('SANDBOX_PATH_DENIED', 'Invalid file path');
  const requested = isAbsolute(input) ? input : resolve(policy.workspaceRoot, input);
  if (policy.mode === 'unrestricted' || policy.mode === 'danger-full-access') return requested;

  const resolved = await canonicalTarget(requested);
  if (operation === 'write') {
    if (policy.mode === 'read-only') {
      throw new AgentError('SANDBOX_PATH_DENIED', 'The current sandbox is read-only');
    }
    const writableRoots = [policy.workspaceRoot, ...policy.additionalWritableRoots];
    if (!writableRoots.some((root) => isPathWithin(root, resolved))) {
      throw new AgentError('SANDBOX_PATH_DENIED', `Path is outside the sandbox roots: ${input}`);
    }
    return resolved;
  }

  const readableRoots = [
    policy.workspaceRoot,
    ...policy.additionalWritableRoots,
    ...(policy.additionalReadableRoots ?? []),
  ];
  if (!readableRoots.some((root) => isPathWithin(root, resolved))) {
    throw new AgentError('SANDBOX_PATH_DENIED', `Path is outside the sandbox roots: ${input}`);
  }
  return resolved;
}
