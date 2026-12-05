import type { ToolDefinition } from '@codingcode/tool';
import { readFileTool } from './read.js';
import { listDirTool } from './list-dir.js';
import { viewImageTool } from './view-image.js';
import { applyPatchTool } from './apply-patch.js';
import { searchTool } from './grep.js';
import { globTool } from './glob.js';

export * from './observation.js';
export {
  readFileTool,
  listDirTool,
  viewImageTool,
  applyPatchTool,
  searchTool,
  globTool,
  extractPatchPaths,
  parseV4APatch,
  applyUpdateChunksToContent,
};
import {
  extractPatchPaths,
  parseV4APatch,
  applyUpdateChunksToContent,
} from './apply-patch.js';

export const FS_TOOLS: readonly ToolDefinition<any, any>[] = [
  readFileTool,
  listDirTool,
  viewImageTool,
  applyPatchTool,
  searchTool,
  globTool,
];
