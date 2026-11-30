import type { ToolDefinition } from '@codingcode/tool';
import { webFetchTool } from './fetch.js';
import { webSearchTool } from './search.js';

export * from './types.js';
export { createWebService } from './service.js';
export { createDeepSeekWebProviders } from './providers/deepseek-api.js';
export { createHttpFetchProvider } from './providers/http-fetch.js';
export { webFetchTool, webSearchTool };

export const WEB_TOOLS: readonly ToolDefinition<any, any>[] = [webFetchTool, webSearchTool];
