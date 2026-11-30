import { describe, it, expect } from 'vitest';
import { webSearchTool } from '@codingcode/web';

describe('webSearchTool', () => {
  it('should have correct tool name and schema', () => {
    expect(webSearchTool.name).toBe('web_search');
    expect(webSearchTool.description).toBeTruthy();
  });

  it('should validate parameters', () => {
    const parsed = webSearchTool.parameters.parse({ query: 'test query' }) as {
      query: string;
      max_results: number;
    };
    expect(parsed.query).toBe('test query');
    expect(parsed.max_results).toBe(8);
  });

  it('should enforce max_results range', () => {
    expect(() => webSearchTool.parameters.parse({ query: 'test', max_results: 0 })).toThrow();
    expect(() => webSearchTool.parameters.parse({ query: 'test', max_results: 50 })).toThrow();
  });

  it('should require query parameter', () => {
    expect(() => webSearchTool.parameters.parse({})).toThrow();
  });
});
