import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { resolveFileTarget, resolveSandboxPolicy } from '@codingcode/sandbox';

describe('sandbox baseline, escalation, and readable/writable root boundaries', () => {
  let workspaceDir: string;
  let externalDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cc-sbx-ws-'));
    externalDir = mkdtempSync(join(tmpdir(), 'cc-sbx-ext-'));
  });

  afterEach(() => {
    if (existsSync(workspaceDir)) rmSync(workspaceDir, { recursive: true, force: true });
    if (existsSync(externalDir)) rmSync(externalDir, { recursive: true, force: true });
  });

  const callRef = { callId: 'c-1', toolName: 'test_tool', argsHash: 'h1' };

  it('grants workspace-write with no network by default under askBeforeExec and honors explicit read-only', () => {
    const def = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-1',
      permissionMode: 'askBeforeExec',
      call: callRef,
    });
    const ro = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-1',
      permissionMode: 'askBeforeExec',
      requestedMode: 'read-only',
      call: callRef,
    });

    expect(def.kind).toBe('ready');
    if (def.kind === 'ready') {
      expect(def.policy.mode).toBe('workspace-write');
      expect(def.policy.network.mode).toBe('none');
    }
    expect(ro.kind).toBe('ready');
    if (ro.kind === 'ready') {
      expect(ro.policy.mode).toBe('read-only');
    }
  });

  it('escalates requireEscalated commands to danger-full-access unless blocked by parentPolicy ceiling', () => {
    const escalated = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-1',
      permissionMode: 'askBeforeExec',
      operation: {
        action: 'exec',
        requiresConfirmation: true,
        requireEscalated: true,
        justification: 'Install npm packages',
      },
      call: callRef,
    });

    expect(escalated.kind).toBe('escalation');
    if (escalated.kind === 'escalation') {
      expect(escalated.policy.mode).toBe('danger-full-access');
      expect(escalated.policy.network.mode).toBe('unrestricted');
      expect(escalated.request.justification).toBe('Install npm packages');
    }

    const parentReady = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-parent',
      permissionMode: 'askBeforeExec',
      call: callRef,
    });
    if (parentReady.kind !== 'ready') throw new Error('expected ready parent policy');

    const childBlocked = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-child',
      permissionMode: 'askBeforeExec',
      parentPolicy: parentReady.policy,
      operation: {
        action: 'exec',
        requiresConfirmation: true,
        requireEscalated: true,
      },
      call: callRef,
    });
    expect(childBlocked.kind).toBe('deny');
  });

  it('escalates out-of-workspace reads via additionalReadableRoots without granting write access', async () => {
    const extFile = join(externalDir, 'automations.yaml');
    writeFileSync(extFile, 'automations: []\n', 'utf8');

    const res = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-1',
      permissionMode: 'askBeforeExec',
      operation: {
        action: 'file',
        workspace: { paths: [extFile], write: false },
      },
      call: callRef,
    });

    expect(res.kind).toBe('escalation');
    if (res.kind !== 'escalation') return;

    expect(res.request.additionalReadableRoots?.length).toBe(1);
    expect(res.request.additionalWritableRoots ?? []).toHaveLength(0);

    const resolvedRead = await resolveFileTarget(res.policy, { path: extFile, operation: 'read' });
    expect(resolvedRead).toContain('automations.yaml');

    await expect(
      resolveFileTarget(res.policy, { path: extFile, operation: 'write' })
    ).rejects.toMatchObject({ code: 'SANDBOX_PATH_DENIED' });
  });

  it('escalates out-of-workspace writes via additionalWritableRoots and permits subsequent read and write', async () => {
    const extFile = join(externalDir, 'created.yaml');

    const res = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-1',
      permissionMode: 'askBeforeExec',
      operation: {
        action: 'file',
        requiresConfirmation: true,
        workspace: { paths: [extFile], write: true },
      },
      call: callRef,
    });

    expect(res.kind).toBe('escalation');
    if (res.kind !== 'escalation') return;

    expect(res.request.additionalWritableRoots?.length).toBe(1);
    const resolvedWrite = await resolveFileTarget(res.policy, {
      path: extFile,
      operation: 'write',
    });
    expect(resolvedWrite).toContain('created.yaml');
  });

  it('keeps non-read-only MCP ready under askBeforeExec workspace-write and denies it in read-only sandbox', () => {
    const askReady = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-mcp-1',
      permissionMode: 'askBeforeExec',
      operation: { action: 'mcp', requiresConfirmation: true },
      call: callRef,
    });
    const roDenied = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-mcp-2',
      permissionMode: 'askBeforeExec',
      requestedMode: 'read-only',
      operation: { action: 'mcp', requiresConfirmation: true },
      call: callRef,
    });
    const roReadAllowed = resolveSandboxPolicy({
      projectPath: workspaceDir,
      sessionId: 's-mcp-3',
      permissionMode: 'askBeforeExec',
      requestedMode: 'read-only',
      operation: { action: 'mcp', requiresConfirmation: false },
      call: callRef,
    });

    expect(askReady.kind).toBe('ready');
    expect(roDenied.kind).toBe('deny');
    expect(roReadAllowed.kind).toBe('ready');
  });
});
