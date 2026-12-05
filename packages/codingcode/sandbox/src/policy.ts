import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { normalizePath, stableJson, type PermissionMode } from '@codingcode/util';
import { isPathWithin } from './file-boundary.js';
import type {
  SandboxMode,
  SandboxNetworkPolicy,
  SandboxPolicy,
  SandboxPolicyContext,
  SandboxResolution,
} from './types.js';

const MODE_RANK: Record<SandboxMode, number> = {
  'read-only': 0,
  'workspace-write': 1,
  'danger-full-access': 2,
  unrestricted: 3,
};

function canonicalRoot(value: string): string | undefined {
  if (!value || !isAbsolute(value)) return undefined;
  return normalizePath(resolve(value));
}

function rootForTargetPath(resolvedPath: string): string {
  try {
    if (statSync(resolvedPath).isDirectory()) return resolvedPath;
  } catch {
    // Non-existent target defaults to its parent directory.
  }
  return dirname(resolvedPath);
}

function fingerprint(policy: Omit<SandboxPolicy, 'fingerprint'>): string {
  return createHash('sha256').update(stableJson(policy)).digest('hex');
}

function requestedMode(permissionMode: PermissionMode): SandboxMode {
  if (permissionMode === 'unrestricted') return 'unrestricted';
  if (permissionMode === 'bypass') return 'danger-full-access';
  return 'workspace-write';
}

function networkFor(context: SandboxPolicyContext, mode: SandboxMode): SandboxNetworkPolicy {
  if (mode === 'danger-full-access' || mode === 'unrestricted') {
    return { mode: 'unrestricted', hosts: [], ports: [] };
  }

  if (context.operation?.network) {
    return {
      mode: 'allowlist',
      hosts: [...context.operation.network.hosts].sort(),
      ports: [...context.operation.network.ports].sort((a, b) => a - b),
    };
  }

  return { mode: 'none', hosts: [], ports: [] };
}

export function resolveSandboxPolicy(context: SandboxPolicyContext): SandboxResolution {
  const workspaceRoot = canonicalRoot(context.projectPath);
  if (!workspaceRoot) return { kind: 'deny', reason: 'projectPath must be an absolute path' };

  const requested = context.requestedMode ?? requestedMode(context.permissionMode);
  const parent = context.parentPolicy;
  const requireEscalated = context.operation?.requireEscalated === true;
  const requiresWrite = context.operation?.workspace?.write === true;
  const nonReadOnlyMcp =
    context.operation?.action === 'mcp' && context.operation.requiresConfirmation === true;
  const hasWorkspacePaths = (context.operation?.workspace?.paths?.length ?? 0) > 0;

  const baseWritableRoots = [
    ...(context.additionalWritableRoots ?? []),
    ...(parent?.additionalWritableRoots ?? []),
  ]
    .map(canonicalRoot)
    .filter((v): v is string => !!v);

  const baseReadableRoots = [
    ...(context.additionalReadableRoots ?? []),
    ...(parent?.additionalReadableRoots ?? []),
  ]
    .map(canonicalRoot)
    .filter((v): v is string => !!v);

  const writableCheckRoots = [workspaceRoot, ...baseWritableRoots];
  const readableCheckRoots = [...writableCheckRoots, ...baseReadableRoots];

  const resolvedOpPaths = hasWorkspacePaths
    ? (context.operation?.workspace?.paths ?? [])
        .filter((p) => p.length > 0)
        .map((p) => normalizePath(resolve(workspaceRoot, p)))
    : [];

  const outsideWritePaths = requiresWrite
    ? resolvedOpPaths.filter((p) => !writableCheckRoots.some((root) => isPathWithin(root, p)))
    : [];

  const outsideReadPaths =
    !requiresWrite && context.operation?.workspace?.write === false
      ? resolvedOpPaths.filter((p) => !readableCheckRoots.some((root) => isPathWithin(root, p)))
      : [];

  if (
    (outsideWritePaths.length > 0 || outsideReadPaths.length > 0 || requireEscalated) &&
    context.permissionMode !== 'askBeforeExec' &&
    context.permissionMode !== 'unrestricted' &&
    context.permissionMode !== 'bypass'
  ) {
    return { kind: 'deny', reason: 'target operation is outside the sandbox roots' };
  }

  let mode: SandboxMode = requested;
  let needsEscalation = false;
  let justification = context.operation?.justification ?? 'This tool call requires elevated sandbox access.';

  if (requireEscalated) {
    if (requested !== 'danger-full-access' && requested !== 'unrestricted') {
      if (context.permissionMode === 'askBeforeExec') {
        mode = 'danger-full-access';
        needsEscalation = true;
        justification =
          context.operation?.justification ??
          'This command requested elevated access outside the default workspace/network sandbox.';
      } else if (context.permissionMode === 'unrestricted') {
        mode = 'unrestricted';
      } else {
        return {
          kind: 'deny',
          reason: `escalated sandbox access cannot widen fixed ${requested} sandbox without interactive approval`,
        };
      }
    }
  } else if (nonReadOnlyMcp && requested === 'read-only') {
    return {
      kind: 'deny',
      reason: 'Non-read-only MCP operation is not allowed in read-only sandbox',
    };
  } else if (
    nonReadOnlyMcp &&
    parent &&
    parent.enforcement === 'required' &&
    context.permissionMode !== 'askBeforeExec'
  ) {
    return {
      kind: 'deny',
      reason:
        'Non-read-only MCP operation requires interactive approval and cannot run in a restricted delegated subagent',
    };
  } else if (
    parent &&
    parent.network.mode === 'none' &&
    context.permissionMode !== 'askBeforeExec' &&
    (context.operation?.network !== undefined || context.operation?.action === 'network')
  ) {
    return {
      kind: 'deny',
      reason:
        'Network access requires interactive approval and cannot widen a network-disabled parent sandbox in a delegated subagent',
    };
  } else if (requiresWrite && requested === 'read-only') {
    if (context.permissionMode === 'askBeforeExec') {
      mode = 'workspace-write';
      needsEscalation = true;
      justification = 'This tool call writes to the workspace.';
    } else {
      return { kind: 'deny', reason: 'The current sandbox is read-only' };
    }
  }

  if (outsideWritePaths.length > 0 && mode !== 'danger-full-access' && mode !== 'unrestricted') {
    if (context.permissionMode === 'askBeforeExec') {
      needsEscalation = true;
      justification =
        context.operation?.justification ??
        `This tool call writes outside the workspace (${outsideWritePaths.join(', ')}).`;
    } else {
      return { kind: 'deny', reason: 'write target is outside the sandbox roots' };
    }
  }

  if (outsideReadPaths.length > 0 && mode !== 'danger-full-access' && mode !== 'unrestricted') {
    if (context.permissionMode === 'askBeforeExec') {
      needsEscalation = true;
      justification =
        context.operation?.justification ??
        `This tool call reads outside the workspace (${outsideReadPaths.join(', ')}).`;
    } else {
      return { kind: 'deny', reason: 'read target is outside the sandbox roots' };
    }
  }

  if (parent && MODE_RANK[mode] > MODE_RANK[parent.mode]) {
    return { kind: 'deny', reason: `sandbox mode ${mode} exceeds parent mode ${parent.mode}` };
  }

  const additionalWritableRoots = [
    ...new Set([
      ...baseWritableRoots,
      ...outsideWritePaths.map((p) => canonicalRoot(rootForTargetPath(p))),
    ]),
  ]
    .filter((value): value is string => value !== undefined)
    .sort();

  const additionalReadableRoots = [
    ...new Set([
      ...baseReadableRoots,
      ...outsideReadPaths.map((p) => canonicalRoot(rootForTargetPath(p))),
    ]),
  ]
    .filter((value): value is string => value !== undefined)
    .sort();

  const policyWithoutFingerprint: Omit<SandboxPolicy, 'fingerprint'> = {
    mode,
    workspaceRoot,
    additionalWritableRoots,
    ...(additionalReadableRoots.length > 0 ? { additionalReadableRoots } : {}),
    network: networkFor(context, mode),
    sessionId: context.sessionId,
    enforcement: mode === 'read-only' || mode === 'workspace-write' ? 'required' : 'disabled',
  };

  const policy: SandboxPolicy = {
    ...policyWithoutFingerprint,
    fingerprint: fingerprint(policyWithoutFingerprint),
  };

  if (needsEscalation) {
    return {
      kind: 'escalation',
      policy,
      request: {
        currentMode: requested,
        targetMode: mode,
        sessionId: context.sessionId,
        workspaceRoot,
        call: context.call ?? { callId: '', toolName: '', argsHash: '' },
        justification,
        ...(additionalReadableRoots.length > 0 ? { additionalReadableRoots } : {}),
        additionalWritableRoots,
      },
    };
  }
  return { kind: 'ready', policy };
}
