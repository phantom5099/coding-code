import { memo, useState, useMemo } from 'react';
import { ChevronRight, ChevronDown, FilePenLine, FileText, Folder, Globe, Search, Terminal, Wrench } from 'lucide-react';
import type { Item } from '@shared/types';
import { buildToolDiff } from '../lib/diff-compute';
import CodeBlock from './CodeBlock';
import DiffBlock from './DiffBlock';

interface ToolSummaryProps {
  toolCall: Item & { type: 'tool_call' };
  toolResult?: Item & { type: 'tool_result' };
}

function getFilePathFromArgs(args: object): string | null {
  const a = args as Record<string, unknown>;
  if (typeof a.path === 'string') return a.path;
  if (typeof a.file_path === 'string') return a.file_path;
  if (typeof a.patch === 'string') {
    const m = a.patch.match(/^\*\*\* (?:Add|Update|Delete) File:\s*(.+)$/m);
    if (m?.[1]) return m[1].trim();
  }
  return null;
}

function getCommand(args: object): string | null {
  const a = args as Record<string, unknown>;
  return typeof a.command === 'string' ? a.command : null;
}

function getSearchQuery(args: object): string | null {
  const a = args as Record<string, unknown>;
  return typeof a.query === 'string' ? a.query : typeof a.regex === 'string' ? a.regex : null;
}

function formatToolArgs(args: object): string {
  try {
    const text = JSON.stringify(args);
    return text && text !== '{}' ? text : '';
  } catch {
    return '';
  }
}

export function toolIcon(name: string) {
  if (name === 'read_file' || name === 'view_image') return FileText;
  if (name === 'apply_patch') return FilePenLine;
  if (name === 'list_dir') return Folder;
  if (name === 'search_files' || name === 'search_code' || name === 'grep_search') return Search;
  if (name === 'shell' || name === 'bash' || name === 'execute_command') return Terminal;
  if (name.includes('url') || name.includes('web') || name.includes('fetch') || name.startsWith('browser_')) return Globe;
  return Wrench;
}

export function buildToolSummaryTitle(
  toolCall: Item & { type: 'tool_call' },
  toolResult?: Item & { type: 'tool_result' }
): { title: string; isError: boolean; isRejected: boolean } {
  const isFileWrite = toolCall.name === 'apply_patch';
  const isReadFile = toolCall.name === 'read_file' || toolCall.name === 'view_image';
  const isShell =
    toolCall.name === 'shell' || toolCall.name === 'bash' || toolCall.name === 'execute_command';
  const isSearch =
    toolCall.name === 'search_files' || toolCall.name === 'search_code' || toolCall.name === 'grep_search';
  const isListDir = toolCall.name === 'list_dir';
  const isRejected = toolCall.status === 'rejected';

  if (isRejected) {
    return { title: `已拒绝 ${toolCall.name}`, isError: false, isRejected: true };
  }

  if (isFileWrite) {
    const path = toolResult?.filePath || getFilePathFromArgs(toolCall.arguments) || '';
    return {
      title: path ? `应用补丁 ${path}` : '应用补丁',
      isError: toolResult ? toolResult.exitCode !== undefined && toolResult.exitCode !== 0 : false,
      isRejected: false,
    };
  }

  if (isReadFile) {
    const path = getFilePathFromArgs(toolCall.arguments);
    return {
      title: path ? `读取文件 ${path}` : '读取文件',
      isError: toolResult ? toolResult.exitCode !== undefined && toolResult.exitCode !== 0 : false,
      isRejected: false,
    };
  }

  if (isShell) {
    const cmd = getCommand(toolCall.arguments);
    return {
      title: cmd ? `执行命令 ${cmd}` : `执行命令 ${toolCall.name}`,
      isError: toolResult ? toolResult.exitCode !== undefined && toolResult.exitCode !== 0 : false,
      isRejected: false,
    };
  }

  if (isSearch) {
    const query = getSearchQuery(toolCall.arguments);
    return {
      title: query ? `搜索 "${query}"` : '搜索文件',
      isError: toolResult ? toolResult.exitCode !== undefined && toolResult.exitCode !== 0 : false,
      isRejected: false,
    };
  }

  if (isListDir) {
    const path = getFilePathFromArgs(toolCall.arguments);
    return {
      title: path ? `列出目录 ${path}` : '列出目录',
      isError: toolResult ? toolResult.exitCode !== undefined && toolResult.exitCode !== 0 : false,
      isRejected: false,
    };
  }

  return {
    title: `${toolCall.name} 结果`,
    isError: toolResult ? toolResult.exitCode !== undefined && toolResult.exitCode !== 0 : false,
    isRejected: false,
  };
}

const ToolSummary = memo(function ToolSummary({ toolCall, toolResult }: ToolSummaryProps) {
  const [open, setOpen] = useState(false);
  const isFileTool = toolCall.name === 'apply_patch';

  const computedResult = useMemo(() => {
    if (!toolResult || !isFileTool) return toolResult;
    if ((toolResult as any).diff) return toolResult;
    return buildToolDiff(toolResult as any, toolCall as any) as any;
  }, [toolResult, toolCall, isFileTool]);

  const effectiveResult = computedResult ?? toolResult;
  const { isError, isRejected } = buildToolSummaryTitle(toolCall, effectiveResult);
  const argsSummary = formatToolArgs(toolCall.arguments);
  const argsFull = JSON.stringify(toolCall.arguments, null, 2);
  const ToolIcon = toolIcon(toolCall.name);
  const statusLabel = isRejected
    ? '已拒绝'
    : isError
      ? '执行失败'
      : toolCall.status === 'pending'
        ? '等待审批'
        : toolCall.status === 'running'
          ? '执行中'
          : '已执行';

  const titleColor = isRejected
    ? 'text-[var(--accent-danger)]'
    : isError
      ? 'text-[var(--accent-danger)]'
      : 'text-[var(--syntax-function)]';

  const displayResult = effectiveResult;

  return (
    <div className="cc-tool-summary pb-1.5 pl-8 pr-4">
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="cc-tool-summary-row flex items-center gap-2 px-2.5 py-1 rounded-md bg-[var(--border-card)] hover:bg-[var(--border-hover)] transition-colors text-[13px]"
      >
        <ToolIcon size={14} strokeWidth={1.7} className={`shrink-0 ${titleColor}`} />
        <span className={`font-mono shrink-0 ${titleColor}`}>{toolCall.name}</span>
        {argsSummary && <span className="cc-tool-args" title={argsSummary}>{argsSummary}</span>}
        {isFileTool &&
          effectiveResult &&
          (effectiveResult.insertions || effectiveResult.deletions) && (
            <span className="text-[var(--text-muted)] text-xs">
              {effectiveResult.insertions ? `+${effectiveResult.insertions}` : ''}
              {effectiveResult.deletions ? ` -${effectiveResult.deletions}` : ''}
            </span>
          )}
        <span className={`cc-tool-status ${isRejected || isError ? 'text-[var(--accent-danger)]' : ''}`}>{statusLabel}</span>
        <span className="cc-tool-disclosure shrink-0">
          {open ? (
            <ChevronDown className={`w-3.5 h-3.5 ${titleColor}`} />
          ) : (
            <ChevronRight className={`w-3.5 h-3.5 ${titleColor}`} />
          )}
        </span>
      </button>
      {open && (
        <div className="cc-tool-expanded-details pt-1.5">
          <pre className="cc-tool-expanded-args">{argsFull}</pre>
          {isFileTool && displayResult?.diff ? (
            <DiffBlock diff={displayResult.diff} />
          ) : displayResult?.output ? (
            <CodeBlock code={displayResult.output.slice(0, 4000)} />
          ) : null}
        </div>
      )}
    </div>
  );
});

export default ToolSummary;
