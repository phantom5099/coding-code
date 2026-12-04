// @ts-nocheck
export interface DiffResult {
  filePath: string;
  diff: string;
  insertions: number;
  deletions: number;
}

export function computeDiff(
  oldContent: string,
  newContent: string
): { diff: string; insertions: number; deletions: number } {
  // New file shortcut: no LCS needed, everything is an insertion
  if (oldContent === '') {
    const newLines = newContent.split('\n');
    const diffLines: string[] = [];
    let insertions = 0;
    for (const line of newLines) {
      diffLines.push(`+${line}`);
      insertions++;
    }
    return { diff: diffLines.join('\n'), insertions, deletions: 0 };
  }

  const oldLines = oldContent.split('\n');
  const newLines = newContent.split('\n');

  const m = oldLines.length;
  const n = newLines.length;

  // Large file protection: use O(n) simplified diff when lines exceed threshold
  const MAX_LCS_LINES = 500;
  if (m > MAX_LCS_LINES || n > MAX_LCS_LINES) {
    return simplifiedDiff(oldLines, newLines);
  }

  // Build LCS table
  const dp = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0)) as number[][];

  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      if (oldLines[i - 1] === newLines[j - 1]) {
        dp[i][j] = dp[i - 1]![j - 1]! + 1;
      } else {
        dp[i][j] = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      }
    }
  }

  // Backtrack to find diff
  const diffLines: string[] = [];
  let i = m,
    j = n;
  let insertions = 0,
    deletions = 0;

  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && oldLines[i - 1] === newLines[j - 1]) {
      diffLines.unshift(` ${oldLines[i - 1]}`);
      i--;
      j--;
    } else if (j > 0 && (i === 0 || dp[i]![j - 1]! >= dp[i - 1]![j]!)) {
      diffLines.unshift(`+${newLines[j - 1]}`);
      insertions++;
      j--;
    } else {
      diffLines.unshift(`-${oldLines[i - 1]}`);
      deletions++;
      i--;
    }
  }

  return {
    diff: diffLines.join('\n'),
    insertions,
    deletions,
  };
}

/**
 * O(n) simplified diff for large files: show all old lines as deletions,
 * all new lines as insertions. No LCS computation.
 */
function simplifiedDiff(
  oldLines: string[],
  newLines: string[]
): { diff: string; insertions: number; deletions: number } {
  const diffLines: string[] = [];
  let deletions = 0;
  let insertions = 0;
  for (const line of oldLines) {
    diffLines.push(`-${line}`);
    deletions++;
  }
  for (const line of newLines) {
    diffLines.push(`+${line}`);
    insertions++;
  }
  return { diff: diffLines.join('\n'), insertions, deletions };
}

export function wrapUnifiedDiff(
  relPath: string,
  oldContent: string,
  diffBody: string,
  insertions: number,
  deletions: number
): DiffResult {
  if (insertions === 0 && deletions === 0) {
    return { filePath: relPath, diff: '', insertions: 0, deletions: 0 };
  }
  const isNewFile = oldContent === '';
  const oldLines = oldContent.split('\n');
  const newLines = diffBody
    .split('\n')
    .filter((l) => l.startsWith('+') || l.startsWith(' '))
    .map((l) => l.slice(1));
  const headerLines = [
    `diff --git a/${relPath} b/${relPath}`,
    ...(isNewFile ? ['new file mode 100644'] : []),
    isNewFile ? '--- /dev/null' : `--- a/${relPath}`,
    `+++ b/${relPath}`,
    `@@ -${isNewFile ? 0 : 1},${isNewFile ? 0 : oldLines.length} +1,${newLines.length} @@`,
  ];
  return {
    filePath: relPath,
    diff: headerLines.join('\n') + '\n' + diffBody,
    insertions,
    deletions,
  };
}

function buildApplyPatchDiff(patchText: string): DiffResult | null {
  const lines = patchText.replace(/\r\n/g, '\n').split('\n');
  const diffLines: string[] = [];
  const files: string[] = [];
  let insertions = 0;
  let deletions = 0;
  let inAddFile = false;

  for (const raw of lines) {
    if (raw === '*** Begin Patch' || raw === '*** End Patch' || raw === '*** End of File') {
      inAddFile = false;
      continue;
    }
    if (raw.startsWith('*** Add File: ')) {
      const p = raw.slice('*** Add File: '.length).trim();
      files.push(p);
      inAddFile = true;
      diffLines.push(`diff --git a/${p} b/${p}`, 'new file mode 100644', '--- /dev/null', `+++ b/${p}`, '@@ -0,0 +1 @@');
      continue;
    }
    if (raw.startsWith('*** Delete File: ')) {
      const p = raw.slice('*** Delete File: '.length).trim();
      files.push(p);
      inAddFile = false;
      diffLines.push(`diff --git a/${p} b/${p}`, `--- a/${p}`, '+++ /dev/null');
      continue;
    }
    if (raw.startsWith('*** Update File: ')) {
      const p = raw.slice('*** Update File: '.length).trim();
      files.push(p);
      inAddFile = false;
      diffLines.push(`diff --git a/${p} b/${p}`, `--- a/${p}`, `+++ b/${p}`);
      continue;
    }
    if (raw.startsWith('*** Move to: ')) {
      const p = raw.slice('*** Move to: '.length).trim();
      diffLines.push(`rename to ${p}`);
      continue;
    }
    if (raw === '@@' || raw.startsWith('@@ ')) {
      diffLines.push(raw === '@@' ? '@@ -1 +1 @@' : `@@ -1 +1 @@ ${raw.slice(3)}`);
      continue;
    }
    if (inAddFile && raw.startsWith('+')) {
      insertions++;
      diffLines.push(raw);
      continue;
    }
    if (raw.startsWith('+')) {
      insertions++;
      diffLines.push(raw);
    } else if (raw.startsWith('-')) {
      deletions++;
      diffLines.push(raw);
    } else if (raw.startsWith(' ')) {
      diffLines.push(raw);
    }
  }

  if (files.length === 0) return null;
  const label = files.length === 1 ? files[0]! : `${files[0]!} (+${files.length - 1})`;
  return {
    filePath: label,
    diff: diffLines.join('\n'),
    insertions,
    deletions,
  };
}

export function buildToolDiff(
  result: Record<string, unknown> & { type: 'tool_result'; name?: string },
  callItem: Record<string, unknown> & { type: 'tool_call'; arguments?: Record<string, unknown> }
): Record<string, unknown> & { type: 'tool_result'; name?: string } {
  if (result.name !== 'apply_patch') return result;
  const args = callItem.arguments ?? {};
  if (typeof args.patch !== 'string') return result;
  const parsed = buildApplyPatchDiff(args.patch);
  if (!parsed) return result;
  return {
    ...result,
    diff: parsed.diff,
    filePath: parsed.filePath,
    insertions: parsed.insertions,
    deletions: parsed.deletions,
  };
}
