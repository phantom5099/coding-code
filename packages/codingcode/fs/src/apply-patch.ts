import { z } from 'zod';
import { existsSync, realpathSync } from 'fs';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import { basename, dirname, join, relative, resolve } from 'path';
import { Effect, Option } from 'effect';
import { AgentError, normalizePath } from '@codingcode/util';
import { defineTool, type ToolExecCtx } from '@codingcode/tool';
import { resolveFileTarget } from '@codingcode/sandbox';
import { FileObservationService, sha256Hex } from './observation.js';

const BEGIN_PATCH = '*** Begin Patch';
const END_PATCH = '*** End Patch';
const ADD_FILE_PREFIX = '*** Add File: ';
const DELETE_FILE_PREFIX = '*** Delete File: ';
const UPDATE_FILE_PREFIX = '*** Update File: ';
const MOVE_TO_PREFIX = '*** Move to: ';
const END_OF_FILE_MARKER = '*** End of File';

export interface UpdateFileChunk {
  readonly changeContext?: string;
  readonly oldLines: readonly string[];
  readonly newLines: readonly string[];
  readonly isEndOfFile: boolean;
}

export type PatchHunk =
  | { readonly kind: 'add'; readonly path: string; readonly lines: readonly string[] }
  | { readonly kind: 'delete'; readonly path: string }
  | {
      readonly kind: 'update';
      readonly path: string;
      readonly movePath?: string;
      readonly chunks: readonly UpdateFileChunk[];
    };

function normalizeUnicodePunctuation(input: string): string {
  return input
    .trim()
    .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, '-')
    .replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ');
}

type LineComparator = (a: string, b: string) => boolean;

const COMPARATORS: readonly LineComparator[] = [
  (a, b) => a === b,
  (a, b) => a.trimEnd() === b.trimEnd(),
  (a, b) => a.trim() === b.trim(),
  (a, b) => normalizeUnicodePunctuation(a) === normalizeUnicodePunctuation(b),
];

function matchAt(
  lines: readonly string[],
  pattern: readonly string[],
  pos: number,
  cmp: LineComparator
): boolean {
  if (pos < 0 || pos + pattern.length > lines.length) return false;
  for (let i = 0; i < pattern.length; i++) {
    if (!cmp(lines[pos + i]!, pattern[i]!)) return false;
  }
  return true;
}

export function seekSequence(
  lines: readonly string[],
  pattern: readonly string[],
  startIdx: number,
  eof: boolean
): { readonly index: number; readonly matchCount: number } | null {
  if (pattern.length === 0) return { index: startIdx, matchCount: 1 };
  if (pattern.length > lines.length) return null;

  const maxStart = lines.length - pattern.length;
  const searchStart = eof && maxStart >= startIdx ? maxStart : startIdx;

  for (const cmp of COMPARATORS) {
    if (eof && maxStart >= startIdx && matchAt(lines, pattern, maxStart, cmp)) {
      return { index: maxStart, matchCount: 1 };
    }
    let firstIdx = -1;
    let count = 0;
    for (let i = searchStart; i <= maxStart; i++) {
      if (matchAt(lines, pattern, i, cmp)) {
        if (firstIdx === -1) firstIdx = i;
        count++;
      }
    }
    if (firstIdx !== -1) {
      return { index: firstIdx, matchCount: count };
    }
  }
  return null;
}

function unwrapPatchEnvelope(raw: string): string[] {
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  const lines = normalized.split('\n');
  if (
    lines.length >= 2 &&
    lines[0]!.startsWith('```') &&
    lines[lines.length - 1]!.trim() === '```'
  ) {
    lines.shift();
    lines.pop();
  }
  while (lines.length > 0 && lines[0]!.trim() === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
  return lines;
}

export function extractPatchPaths(rawPatch: string): string[] {
  const paths = new Set<string>();
  for (const rawLine of rawPatch.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trimEnd();
    if (line.startsWith(ADD_FILE_PREFIX)) paths.add(line.slice(ADD_FILE_PREFIX.length).trim());
    else if (line.startsWith(DELETE_FILE_PREFIX))
      paths.add(line.slice(DELETE_FILE_PREFIX.length).trim());
    else if (line.startsWith(UPDATE_FILE_PREFIX))
      paths.add(line.slice(UPDATE_FILE_PREFIX.length).trim());
    else if (line.startsWith(MOVE_TO_PREFIX)) paths.add(line.slice(MOVE_TO_PREFIX.length).trim());
  }
  return [...paths].filter(Boolean);
}

function isFileHeader(line: string): boolean {
  return (
    line.startsWith(ADD_FILE_PREFIX) ||
    line.startsWith(DELETE_FILE_PREFIX) ||
    line.startsWith(UPDATE_FILE_PREFIX) ||
    line.trim() === END_PATCH
  );
}

export function parseV4APatch(rawPatch: string): PatchHunk[] {
  const lines = unwrapPatchEnvelope(rawPatch);
  if (lines.length < 2 || lines[0]!.trim() !== BEGIN_PATCH) {
    throw new AgentError(
      'TOOL_EXECUTION_FAILED',
      `Invalid patch format: first line must be "${BEGIN_PATCH}"`
    );
  }
  if (lines[lines.length - 1]!.trim() !== END_PATCH) {
    throw new AgentError(
      'TOOL_EXECUTION_FAILED',
      `Invalid patch format: last line must be "${END_PATCH}"`
    );
  }

  const hunks: PatchHunk[] = [];
  let idx = 1;
  const end = lines.length - 1;

  while (idx < end) {
    const header = lines[idx]!;
    if (header.trim() === '') {
      idx++;
      continue;
    }

    if (header.startsWith(ADD_FILE_PREFIX)) {
      const filePath = header.slice(ADD_FILE_PREFIX.length).trim();
      if (!filePath) {
        throw new AgentError('TOOL_EXECUTION_FAILED', 'Add File header is missing file path');
      }
      idx++;
      const addedLines: string[] = [];
      while (idx < end && !isFileHeader(lines[idx]!)) {
        const line = lines[idx]!;
        if (!line.startsWith('+')) {
          throw new AgentError(
            'TOOL_EXECUTION_FAILED',
            `Invalid Add File line in "${filePath}": expected '+' prefix, got "${line.slice(0, 40)}"`
          );
        }
        addedLines.push(line.slice(1));
        idx++;
      }
      hunks.push({ kind: 'add', path: filePath, lines: addedLines });
      continue;
    }

    if (header.startsWith(DELETE_FILE_PREFIX)) {
      const filePath = header.slice(DELETE_FILE_PREFIX.length).trim();
      if (!filePath) {
        throw new AgentError('TOOL_EXECUTION_FAILED', 'Delete File header is missing file path');
      }
      idx++;
      hunks.push({ kind: 'delete', path: filePath });
      continue;
    }

    if (header.startsWith(UPDATE_FILE_PREFIX)) {
      const filePath = header.slice(UPDATE_FILE_PREFIX.length).trim();
      if (!filePath) {
        throw new AgentError('TOOL_EXECUTION_FAILED', 'Update File header is missing file path');
      }
      idx++;
      let movePath: string | undefined;
      if (idx < end && lines[idx]!.startsWith(MOVE_TO_PREFIX)) {
        movePath = lines[idx]!.slice(MOVE_TO_PREFIX.length).trim();
        if (!movePath) {
          throw new AgentError('TOOL_EXECUTION_FAILED', 'Move to header is missing target path');
        }
        idx++;
      }

      const chunks: UpdateFileChunk[] = [];
      while (idx < end && !isFileHeader(lines[idx]!)) {
        let changeContext: string | undefined;
        const current = lines[idx]!;
        if (current === '@@') {
          idx++;
        } else if (current.startsWith('@@ ')) {
          changeContext = current.slice(3);
          idx++;
        } else if (chunks.length > 0) {
          throw new AgentError(
            'TOOL_EXECUTION_FAILED',
            `Unexpected line in Update File "${filePath}": expected "@@" or file header, got "${current.slice(0, 40)}"`
          );
        }

        const oldLines: string[] = [];
        const newLines: string[] = [];
        let isEndOfFile = false;
        let sawBodyLine = false;

        while (idx < end && !isFileHeader(lines[idx]!)) {
          const bodyLine = lines[idx]!;
          if (bodyLine === '@@' || bodyLine.startsWith('@@ ')) {
            break;
          }
          if (bodyLine.trim() === END_OF_FILE_MARKER) {
            isEndOfFile = true;
            idx++;
            break;
          }
          if (bodyLine === '') {
            oldLines.push('');
            newLines.push('');
            sawBodyLine = true;
            idx++;
            continue;
          }
          const prefix = bodyLine[0];
          const rest = bodyLine.slice(1);
          if (prefix === ' ') {
            oldLines.push(rest);
            newLines.push(rest);
            sawBodyLine = true;
            idx++;
          } else if (prefix === '-') {
            oldLines.push(rest);
            sawBodyLine = true;
            idx++;
          } else if (prefix === '+') {
            newLines.push(rest);
            sawBodyLine = true;
            idx++;
          } else {
            throw new AgentError(
              'TOOL_EXECUTION_FAILED',
              `Invalid hunk line in "${filePath}": expected ' ', '+', or '-', got "${bodyLine.slice(0, 40)}"`
            );
          }
        }

        if (!sawBodyLine) {
          throw new AgentError(
            'TOOL_EXECUTION_FAILED',
            `Empty hunk in Update File "${filePath}"`
          );
        }

        chunks.push({
          ...(changeContext !== undefined ? { changeContext } : {}),
          oldLines,
          newLines,
          isEndOfFile,
        });
      }

      if (chunks.length === 0 && !movePath) {
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `Update File "${filePath}" has no hunks and no Move to target`
        );
      }

      hunks.push({
        kind: 'update',
        path: filePath,
        ...(movePath ? { movePath } : {}),
        chunks,
      });
      continue;
    }

    throw new AgentError(
      'TOOL_EXECUTION_FAILED',
      `Unknown patch directive: "${header.slice(0, 60)}"`
    );
  }

  if (hunks.length === 0) {
    throw new AgentError('TOOL_EXECUTION_FAILED', 'Patch contains no file operations');
  }

  return hunks;
}

export function applyUpdateChunksToContent(
  originalContent: string,
  chunks: readonly UpdateFileChunk[],
  displayPath: string
): string {
  if (chunks.length === 0) return originalContent;

  const eol = originalContent.includes('\r\n') ? '\r\n' : '\n';
  const normalized = originalContent.replace(/\r\n/g, '\n');
  const hadTrailingNewline = normalized.endsWith('\n');
  const lines = normalized === '' ? [] : normalized.split('\n');
  if (hadTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const replacements: Array<{
    readonly startIdx: number;
    readonly oldLen: number;
    readonly newLines: readonly string[];
  }> = [];
  let cursor = 0;

  for (const chunk of chunks) {
    if (chunk.changeContext !== undefined && chunk.changeContext.trim() !== '') {
      const ctxMatch = seekSequence(lines, [chunk.changeContext], cursor, false);
      if (!ctxMatch) {
        throw new AgentError(
          'TOOL_EXECUTION_FAILED',
          `Failed to find context header "@@ ${chunk.changeContext}" in "${displayPath}"`
        );
      }
      cursor = ctxMatch.index + 1;
    }

    if (chunk.oldLines.length === 0) {
      const insertIdx = lines.length;
      replacements.push({ startIdx: insertIdx, oldLen: 0, newLines: chunk.newLines });
      continue;
    }

    let pattern = chunk.oldLines;
    let newSlice = chunk.newLines;
    let found = seekSequence(lines, pattern, cursor, chunk.isEndOfFile);

    if (!found && pattern.length > 0 && pattern[pattern.length - 1] === '') {
      pattern = pattern.slice(0, -1);
      if (newSlice.length > 0 && newSlice[newSlice.length - 1] === '') {
        newSlice = newSlice.slice(0, -1);
      }
      found = seekSequence(lines, pattern, cursor, chunk.isEndOfFile);
    }

    if (!found) {
      const preview = chunk.oldLines.slice(0, 4).join('\n');
      throw new AgentError(
        'TOOL_EXECUTION_FAILED',
        `Failed to match hunk in "${displayPath}" starting near:\n${preview}`
      );
    }

    if (
      chunks.length === 1 &&
      chunk.changeContext === undefined &&
      !chunk.isEndOfFile &&
      found.matchCount > 1
    ) {
      throw new AgentError(
        'TOOL_EXECUTION_FAILED',
        `Ambiguous hunk in "${displayPath}": target lines matched ${found.matchCount} locations. Include more context lines or an "@@ <header>" anchor.`
      );
    }

    replacements.push({
      startIdx: found.index,
      oldLen: pattern.length,
      newLines: newSlice,
    });
    cursor = found.index + pattern.length;
  }

  const resultLines = [...lines];
  for (let i = replacements.length - 1; i >= 0; i--) {
    const rep = replacements[i]!;
    resultLines.splice(rep.startIdx, rep.oldLen, ...rep.newLines);
  }

  if (resultLines.length === 0) return '';
  const joined = resultLines.join(eol);
  return hadTrailingNewline || originalContent === '' ? `${joined}${eol}` : joined;
}

async function atomicWriteFile(filePath: string, content: Buffer): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(tmpPath, content);
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

interface PlannedCommit {
  readonly summaryLine: string;
  readonly writes: ReadonlyArray<{ readonly targetPath: string; readonly content: Buffer }>;
  readonly deletes: readonly string[];
}

const MCP_CONFIG_RE = /(?:^|\/)\.codingcode\/mcp\.ya?ml$/i;
const HOOKS_CONFIG_RE = /(?:^|\/)\.codingcode\/hooks\.ya?ml$/i;

function sanitizeSegments(p: string): string {
  return normalizePath(p)
    .split('/')
    .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : seg.replace(/[.\s]+$/g, '')))
    .join('/');
}

function resolveRealOrParent(targetPath: string): string {
  const abs = resolve(targetPath);
  const tail: string[] = [];
  let cur = abs;
  while (true) {
    if (existsSync(cur)) {
      try {
        const realBase = realpathSync(cur);
        return tail.length > 0 ? join(realBase, ...tail.reverse()) : realBase;
      } catch {
        return abs;
      }
    }
    const parent = dirname(cur);
    if (parent === cur) return abs;
    tail.push(basename(cur));
    cur = parent;
  }
}

function assertWritablePatchTarget(targetPath: string, ctx: ToolExecCtx): void {
  const candidates = [
    sanitizeSegments(targetPath),
    sanitizeSegments(resolveRealOrParent(targetPath)),
  ];
  if (candidates.some((c) => MCP_CONFIG_RE.test(c))) {
    throw new AgentError(
      'TOOL_NOT_ALLOWED',
      'Direct modification of mcp.yaml/mcp.yml via apply_patch is not allowed; use manage_mcp to manage project MCP servers.'
    );
  }
  if (
    candidates.some((c) => HOOKS_CONFIG_RE.test(c)) &&
    (ctx.agentName !== undefined ||
      (ctx.permissionMode === 'bypass' && ctx.sandboxPolicy?.enforcement === 'required'))
  ) {
    throw new AgentError(
      'TOOL_NOT_ALLOWED',
      'Subagents and unattended sandboxed sessions are not allowed to modify hooks.yaml/hooks.yml.'
    );
  }
}

const applyPatchParams = z.object({
  patch: z
    .string()
    .min(1)
    .describe(
      'V4A patch envelope starting with "*** Begin Patch" and ending with "*** End Patch", using "*** Add File:", "*** Update File:" (optional "*** Move to:"), and "*** Delete File:" sections.'
    ),
});

export const applyPatchTool = defineTool({
  name: 'apply_patch',
  concurrencySafe: false,
  compactable: false,
  includeInMemory: true,
  approval: { action: 'file', requiresConfirmation: true },
  describeOperation: (args) => ({
    action: 'file',
    requiresConfirmation: true,
    workspace: { paths: extractPatchPaths(args.patch ?? ''), write: true },
  }),
  description:
    'Create, edit, move, or delete one or more files atomically using the V4A patch format ("*** Begin Patch" ... "*** End Patch"). Always read existing files with read_file before updating or deleting them.',
  parameters: applyPatchParams,
  execute: ({ patch }, ctx) =>
    Effect.gen(function* () {
      if (!ctx?.session?.cwd || !ctx.sandboxPolicy) {
        return yield* Effect.fail(
          new AgentError('SANDBOX_PATH_DENIED', 'apply_patch requires a sandbox project path')
        );
      }
      const baseCwd = ctx.session.cwd;
      const sessionId = ctx.session.sessionId;
      const policy = ctx.sandboxPolicy;
      const obsOpt = yield* Effect.serviceOption(FileObservationService);

      const hunks = yield* Effect.try({
        try: () => parseV4APatch(patch),
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('apply_patch', e)),
      });

      const planned = yield* Effect.tryPromise({
        try: async (): Promise<PlannedCommit[]> => {
          const virtualBuffers = new Map<string, Buffer | null>();
          const verifiedExisting = new Set<string>();

          const readExistingChecked = async (resolvedPath: string, label: string): Promise<Buffer> => {
            const inMem = virtualBuffers.get(resolvedPath);
            if (inMem === null) {
              throw new AgentError(
                'TOOL_EXECUTION_FAILED',
                `File "${label}" was already deleted earlier in this patch`
              );
            }
            if (inMem !== undefined) return inMem;

            if (!existsSync(resolvedPath)) {
              throw new AgentError('TOOL_EXECUTION_FAILED', `File does not exist: ${label}`);
            }
            const diskBuf = await readFile(resolvedPath);
            if (Option.isSome(obsOpt) && sessionId && !verifiedExisting.has(resolvedPath)) {
              const observed = obsOpt.value.get(sessionId, resolvedPath);
              if (!observed) {
                throw new AgentError(
                  'TOOL_EXECUTION_FAILED',
                  `File "${label}" has not been read in this session. Read it with read_file before patching or deleting it.`
                );
              }
              const diskHash = sha256Hex(diskBuf);
              if (observed !== diskHash) {
                throw new AgentError(
                  'TOOL_EXECUTION_FAILED',
                  `File "${label}" changed externally since last read. Re-read it with read_file before applying a patch.`
                );
              }
              verifiedExisting.add(resolvedPath);
            }
            virtualBuffers.set(resolvedPath, diskBuf);
            return diskBuf;
          };

          const commits: PlannedCommit[] = [];

          for (const hunk of hunks) {
            if (hunk.kind === 'add') {
              const targetPath = await resolveFileTarget(policy, {
                path: hunk.path,
                operation: 'write',
              });
              assertWritablePatchTarget(targetPath, ctx);
              const rel = relative(baseCwd, targetPath).replaceAll('\\', '/') || hunk.path;
              const inMem = virtualBuffers.get(targetPath);
              const existsNow = inMem !== undefined ? inMem !== null : existsSync(targetPath);
              if (existsNow) {
                throw new AgentError(
                  'TOOL_EXECUTION_FAILED',
                  `Cannot Add File "${rel}": file already exists. Read it with read_file and use "*** Update File: ${hunk.path}".`
                );
              }
              const text = hunk.lines.length === 0 ? '' : `${hunk.lines.join('\n')}\n`;
              const buf = Buffer.from(text, 'utf8');
              virtualBuffers.set(targetPath, buf);
              commits.push({
                summaryLine: `A ${rel}`,
                writes: [{ targetPath, content: buf }],
                deletes: [],
              });
              continue;
            }

            if (hunk.kind === 'delete') {
              const targetPath = await resolveFileTarget(policy, {
                path: hunk.path,
                operation: 'write',
              });
              assertWritablePatchTarget(targetPath, ctx);
              const rel = relative(baseCwd, targetPath).replaceAll('\\', '/') || hunk.path;
              await readExistingChecked(targetPath, rel);
              virtualBuffers.set(targetPath, null);
              commits.push({
                summaryLine: `D ${rel}`,
                writes: [],
                deletes: [targetPath],
              });
              continue;
            }

            const srcPath = await resolveFileTarget(policy, {
              path: hunk.path,
              operation: 'write',
            });
            assertWritablePatchTarget(srcPath, ctx);
            const srcRel = relative(baseCwd, srcPath).replaceAll('\\', '/') || hunk.path;
            const origBuf = await readExistingChecked(srcPath, srcRel);
            const updatedText = applyUpdateChunksToContent(
              origBuf.toString('utf8'),
              hunk.chunks,
              srcRel
            );
            const updatedBuf = Buffer.from(updatedText, 'utf8');

            if (hunk.movePath) {
              const destPath = await resolveFileTarget(policy, {
                path: hunk.movePath,
                operation: 'write',
              });
              assertWritablePatchTarget(destPath, ctx);
              const destRel = relative(baseCwd, destPath).replaceAll('\\', '/') || hunk.movePath;
              if (destPath !== srcPath) {
                const destExists =
                  virtualBuffers.get(destPath) !== undefined
                    ? virtualBuffers.get(destPath) !== null
                    : existsSync(destPath);
                if (destExists) {
                  throw new AgentError(
                    'TOOL_EXECUTION_FAILED',
                    `Cannot move "${srcRel}" to existing file "${destRel}"`
                  );
                }
                virtualBuffers.set(srcPath, null);
                virtualBuffers.set(destPath, updatedBuf);
                commits.push({
                  summaryLine: `R ${srcRel} -> ${destRel}`,
                  writes: [{ targetPath: destPath, content: updatedBuf }],
                  deletes: [srcPath],
                });
                continue;
              }
            }

            virtualBuffers.set(srcPath, updatedBuf);
            commits.push({
              summaryLine: `M ${srcRel}`,
              writes: [{ targetPath: srcPath, content: updatedBuf }],
              deletes: [],
            });
          }

          return commits;
        },
        catch: (e) => (e instanceof AgentError ? e : AgentError.toolExecutionFailed('apply_patch', e)),
      });

      yield* Effect.tryPromise({
        try: async () => {
          for (const commit of planned) {
            for (const w of commit.writes) {
              await atomicWriteFile(w.targetPath, w.content);
              if (Option.isSome(obsOpt) && sessionId) {
                obsOpt.value.record(sessionId, w.targetPath, sha256Hex(w.content));
              }
            }
            for (const del of commit.deletes) {
              await unlink(del).catch(() => undefined);
              if (Option.isSome(obsOpt) && sessionId) {
                obsOpt.value.forget(sessionId, del);
              }
            }
          }
        },
        catch: (e) => AgentError.toolExecutionFailed('apply_patch', e),
      });

      return [
        'Success. Updated the following files:',
        ...planned.map((c) => c.summaryLine),
      ].join('\n');
    }),
});
