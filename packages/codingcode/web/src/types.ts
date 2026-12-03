import type { SandboxPolicy } from '@codingcode/sandbox';

export interface WebSearchRequest {
  readonly query: string;
  readonly maxResults: number;
  readonly signal: AbortSignal;
}

export interface WebSearchResult {
  readonly title: string;
  readonly url: string;
  readonly snippet: string;
  readonly content?: string;
}

export interface WebFetchRequest {
  readonly url: string;
  readonly maxLength: number;
  readonly signal: AbortSignal;
  readonly sandboxPolicy: SandboxPolicy;
}

export interface WebFetchResult {
  readonly url: string;
  readonly title?: string;
  readonly status?: string;
  readonly contentType?: string;
  readonly content: string;
  readonly truncated: boolean;
  readonly originalLength: number;
}

export interface WebSearchProvider {
  readonly id: string;
  readonly allowedTargets: readonly { readonly host: string; readonly port: number }[];
  search(req: WebSearchRequest): Promise<WebSearchResult[]>;
}

export interface WebFetchProvider {
  readonly id: string;
  readonly allowedTargets: readonly { readonly host: string; readonly port: number }[];
  fetch(req: WebFetchRequest): Promise<WebFetchResult>;
}
