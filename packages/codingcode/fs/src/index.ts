import { Effect } from 'effect';
import type { ToolDefinition } from '@codingcode/tool';
import { createReadFileTool } from './read.js';
import { listDirTool } from './list-dir.js';
import { viewImageTool } from './view-image.js';
import {
  createApplyPatchTool,
  extractPatchPaths,
  parseV4APatch,
  applyUpdateChunksToContent,
} from './apply-patch.js';
import { searchTool } from './grep.js';
import { globTool } from './glob.js';
import { FileObservationService, type FileObservationShape } from './observation.js';

export * from './observation.js';
export {
  createReadFileTool,
  listDirTool,
  viewImageTool,
  createApplyPatchTool,
  searchTool,
  globTool,
  extractPatchPaths,
  parseV4APatch,
  applyUpdateChunksToContent,
};

export const createFsTools = (obs?: FileObservationShape): readonly ToolDefinition<any>[] => [
  createReadFileTool(obs),
  listDirTool,
  viewImageTool,
  createApplyPatchTool(obs),
  searchTool,
  globTool,
];

export const makeFsTools: Effect.Effect<
  readonly ToolDefinition<any>[],
  never,
  FileObservationService
> = Effect.gen(function* () {
  const obs = yield* FileObservationService;
  return createFsTools(obs);
});
