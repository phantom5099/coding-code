import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { Effect } from 'effect';
import {
  globTool,
  listDirTool,
  createReadFileTool,
  searchTool,
  viewImageTool,
} from '@codingcode/fs';
import { testSandboxPolicy } from '../../../helpers/sandbox.js';

const readFileTool = createReadFileTool();

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

describe('fs read, view_image, list_dir, and parameterized search tools', () => {
  let workspaceDir: string;

  beforeEach(() => {
    workspaceDir = mkdtempSync(join(tmpdir(), 'cc-fs-tools-test-'));
  });

  afterEach(() => {
    if (existsSync(workspaceDir)) {
      rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  const makeCtx = () => ({
    session: { cwd: workspaceDir, sessionId: 'fs-sess' },
    model: 'test-model',
    sandboxPolicy: testSandboxPolicy(workspaceDir),
  });

  it('rejects binary NUL files from text dump and truncates overlong lines in read_file', async () => {
    writeFileSync(join(workspaceDir, 'bin.dat'), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    writeFileSync(join(workspaceDir, 'long.txt'), `${'x'.repeat(2500)}\nsecond line\n`, 'utf8');

    const binOut = (await Effect.runPromise(
      readFileTool.execute({ path: 'bin.dat', offset: 1, limit: 50 }, makeCtx())
    )) as string;
    const longOut = (await Effect.runPromise(
      readFileTool.execute({ path: 'long.txt', offset: 1, limit: 1 }, makeCtx())
    )) as string;

    expect(binOut).not.toContain('\u0000');
    expect(longOut.length).toBeLessThan(2400);
    expect(longOut).toContain('offset=2');
  });

  it('returns multimodal IncomingPart array from view_image and rejects non-image files', async () => {
    writeFileSync(join(workspaceDir, 'pixel.png'), TINY_PNG);
    writeFileSync(join(workspaceDir, 'plain.txt'), 'not an image', 'utf8');

    const parts = await Effect.runPromise(
      viewImageTool.execute({ path: 'pixel.png' }, makeCtx())
    );
    const badExit = await Effect.runPromiseExit(
      viewImageTool.execute({ path: 'plain.txt' }, makeCtx())
    );

    expect(Array.isArray(parts)).toBe(true);
    const media = (parts as any[]).find((p) => p.type === 'media');
    expect(media).toBeDefined();
    expect(media.declaredMimeType).toBe('image/png');
    expect(Buffer.from(media.bytes).equals(TINY_PNG)).toBe(true);
    expect(badExit._tag).toBe('Failure');
  });

  it('lists directories up to requested depth while skipping node_modules', async () => {
    mkdirSync(join(workspaceDir, 'src/nested'), { recursive: true });
    mkdirSync(join(workspaceDir, 'node_modules/pkg'), { recursive: true });
    writeFileSync(join(workspaceDir, 'src/index.ts'), 'export {};\n', 'utf8');
    writeFileSync(join(workspaceDir, 'src/nested/deep.ts'), 'export {};\n', 'utf8');
    writeFileSync(join(workspaceDir, 'node_modules/pkg/index.js'), '', 'utf8');

    const shallow = (await Effect.runPromise(
      listDirTool.execute({ depth: 1 }, makeCtx())
    )) as string;
    const deeper = (await Effect.runPromise(
      listDirTool.execute({ depth: 2 }, makeCtx())
    )) as string;

    expect(shallow).toContain('src/');
    expect(shallow).not.toContain('src/index.ts');
    expect(deeper).toContain('src/index.ts');
    expect(deeper).not.toContain('src/nested/deep.ts');
    expect(deeper).not.toContain('node_modules/pkg');
  });

  it('supports case_sensitive, fixed_strings, context_lines, and output_mode in search_code', async () => {
    mkdirSync(join(workspaceDir, 'sub'), { recursive: true });
    writeFileSync(
      join(workspaceDir, 'sub/sample.ts'),
      ['const header = 0;', 'const literal = "[a-z]+";', 'const Token = "ABC";', ''].join('\n'),
      'utf8'
    );

    const fixedOut = (await Effect.runPromise(
      searchTool.execute(
        {
          pattern: '[a-z]+',
          glob: '**/*.ts',
          fixed_strings: true,
          context_lines: 1,
          max_results: 10,
        },
        makeCtx()
      )
    )) as string;

    const caseMiss = (await Effect.runPromise(
      searchTool.execute(
        {
          pattern: 'token',
          glob: '**/*.ts',
          case_sensitive: true,
          max_results: 10,
        },
        makeCtx()
      )
    )) as string;

    const filesMode = (await Effect.runPromise(
      searchTool.execute(
        {
          pattern: 'Token',
          path: 'sub',
          glob: '*.ts',
          case_sensitive: true,
          output_mode: 'files_with_matches',
          max_results: 10,
        },
        makeCtx()
      )
    )) as string;

    expect(fixedOut).toContain('sub/sample.ts:2:');
    expect(fixedOut).toContain('sub/sample.ts-1-');
    expect(caseMiss).toContain('No matches');
    expect(filesMode).toContain('sub/sample.ts');
    expect(filesMode).not.toContain('const Token');
  });

  it('sorts search_files matches by modification time descending', async () => {
    const older = join(workspaceDir, 'older.ts');
    const newer = join(workspaceDir, 'newer.ts');
    writeFileSync(older, '// old', 'utf8');
    writeFileSync(newer, '// new', 'utf8');
    const t0 = new Date('2024-01-01T00:00:00Z');
    const t1 = new Date('2025-06-01T00:00:00Z');
    utimesSync(older, t0, t0);
    utimesSync(newer, t1, t1);

    const out = (await Effect.runPromise(
      globTool.execute({ pattern: '*.ts', path: '.', max_results: 10 }, makeCtx())
    )) as string;

    const lines = out.split('\n').slice(1);
    expect(lines[0]).toBe('newer.ts');
    expect(lines[1]).toBe('older.ts');
  });
});
