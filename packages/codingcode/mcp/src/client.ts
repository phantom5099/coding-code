import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Effect, TSemaphore, STM } from 'effect';
import { textPart, type IncomingPart, type ToolReturnValue } from '@codingcode/util';
import type { McpRawTool, McpResourceDescriptor, McpServerConfig } from './types.js';

export interface McpErrorInfo {
  readonly serverName: string;
  readonly toolName: string;
  readonly cause: unknown;
}

export class McpError extends Error {
  public readonly serverName: string;
  public readonly toolName: string;

  constructor(info: McpErrorInfo) {
    super(`[MCP:${info.serverName}] ${info.toolName} failed: ${String(info.cause)}`);
    this.serverName = info.serverName;
    this.toolName = info.toolName;
  }
}

type RawMcpContentItem = {
  type?: string;
  text?: string;
  data?: string;
  mimeType?: string;
  resource?: {
    uri?: string;
    mimeType?: string;
    text?: string;
    blob?: string;
  };
};

function convertMcpContent(items: readonly RawMcpContentItem[]): ToolReturnValue {
  const parts: IncomingPart[] = [];
  for (const item of items) {
    if (item.type === 'text' && typeof item.text === 'string') {
      parts.push(textPart(item.text));
      continue;
    }
    if (item.type === 'image' && typeof item.data === 'string') {
      parts.push({
        type: 'media',
        bytes: new Uint8Array(Buffer.from(item.data, 'base64')),
        ...(item.mimeType ? { declaredMimeType: item.mimeType } : {}),
      });
      continue;
    }
    if (item.type === 'resource' && item.resource) {
      const res = item.resource;
      if (typeof res.text === 'string') {
        const header = res.uri ? `[Resource: ${res.uri}]\n` : '';
        parts.push(textPart(`${header}${res.text}`));
      } else if (typeof res.blob === 'string') {
        parts.push({
          type: 'media',
          bytes: new Uint8Array(Buffer.from(res.blob, 'base64')),
          ...(res.mimeType ? { declaredMimeType: res.mimeType } : {}),
          ...(res.uri ? { filename: res.uri.split('/').pop() } : {}),
        });
      }
    }
  }
  if (parts.length === 0) return '';
  if (parts.every((p) => p.type === 'text')) {
    return parts.map((p) => p.text).join('\n');
  }
  return parts;
}

const MAX_STDERR_CHARS = 4096;
const CONNECT_TIMEOUT_MS = 15_000;

export class McpClient {
  private semaphore: TSemaphore.TSemaphore | null = null;
  private client: Client;
  private transport: StdioClientTransport | StreamableHTTPClientTransport;
  private reconnectAttempts = 0;
  private maxReconnect = 3;
  private destroyed = false;
  private stderrTail = '';

  constructor(
    private config: McpServerConfig,
    projectPath?: string
  ) {
    this.client = new Client({ name: 'codingcode', version: '1.0.0' }, { capabilities: {} });

    if (config.command) {
      const rawCwd = config.cwd?.trim();
      const resolvedCwd = rawCwd
        ? projectPath
          ? resolve(projectPath, rawCwd)
          : rawCwd
        : projectPath || undefined;
      const stdio = new StdioClientTransport({
        command: config.command,
        args: config.args ?? [],
        env: config.env,
        ...(resolvedCwd ? { cwd: resolvedCwd } : {}),
        stderr: 'pipe',
      });
      stdio.stderr?.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        this.stderrTail = (this.stderrTail + text).slice(-MAX_STDERR_CHARS);
      });
      this.transport = stdio;
    } else if (config.url) {
      this.transport = new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: config.headers ? { headers: config.headers } : undefined,
      });
    } else {
      throw new Error(`MCP server '${config.name}' must have either command or url`);
    }
  }

  getStderrTail(): string {
    return this.stderrTail.trim();
  }

  async connect(): Promise<void> {
    await this.client.connect(this.transport, { timeout: CONNECT_TIMEOUT_MS });
    this.reconnectAttempts = 0;

    if (this.transport instanceof StdioClientTransport) {
      const proc = (
        this.transport as unknown as { _process?: { on: (e: string, cb: () => void) => void } }
      )._process;
      if (proc) {
        proc.on('exit', () => {
          if (!this.destroyed && this.config.autoReconnect !== false) {
            this.tryReconnect();
          }
        });
      }
    }
  }

  private async tryReconnect(): Promise<void> {
    if (this.destroyed) return;
    if (this.reconnectAttempts >= this.maxReconnect) return;
    const delay = Math.min(1000 * Math.pow(2, this.reconnectAttempts), 10000);
    await new Promise((r) => setTimeout(r, delay));
    this.reconnectAttempts++;
    try {
      await this.connect();
    } catch {
      this.tryReconnect();
    }
  }

  async listTools(): Promise<McpRawTool[]> {
    const caps = this.client.getServerCapabilities();
    if (caps && !caps.tools) return [];
    const result = await this.client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS });
    return result.tools.map((t) => ({
      name: t.name,
      description: t.description ?? '',
      inputSchema: (t.inputSchema as Record<string, unknown>) ?? {},
      readOnlyHint: t.annotations?.readOnlyHint ?? false,
    }));
  }

  async listResources(): Promise<Omit<McpResourceDescriptor, 'server'>[]> {
    try {
      const result = await this.client.listResources();
      return (result.resources ?? []).map((r) => ({
        uri: r.uri,
        name: r.name,
        ...(r.description ? { description: r.description } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {}),
      }));
    } catch {
      return [];
    }
  }

  readResource(uri: string): Effect.Effect<ToolReturnValue, McpError> {
    const self = this;
    return Effect.tryPromise({
      try: async () => {
        const result = await self.client.readResource({ uri }, { timeout: 60_000 });
        const items: RawMcpContentItem[] = (result.contents ?? []).map((c) => ({
          type: 'resource',
          resource: c as RawMcpContentItem['resource'],
        }));
        return convertMcpContent(items);
      },
      catch: (cause) =>
        new McpError({ serverName: self.config.name, toolName: `resource:${uri}`, cause }),
    });
  }

  callTool(name: string, args: Record<string, unknown>): Effect.Effect<ToolReturnValue, McpError> {
    const self = this;
    return Effect.gen(function* () {
      if (!self.semaphore) {
        self.semaphore = yield* STM.commit(TSemaphore.make(self.config.concurrency ?? 3));
      }

      return yield* TSemaphore.withPermits(
        self.semaphore,
        1
      )(
        Effect.tryPromise({
          try: async () => {
            const result = await self.client.callTool({ name, arguments: args }, undefined, {
              timeout: 60_000,
            });
            const content = (result.content ?? []) as RawMcpContentItem[];
            return convertMcpContent(content);
          },
          catch: (cause) => new McpError({ serverName: self.config.name, toolName: name, cause }),
        })
      );
    });
  }

  async disconnect(): Promise<void> {
    this.destroyed = true;
    await this.client.close();
  }
}
