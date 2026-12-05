import { build } from 'esbuild';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, '..');
const require = createRequire(import.meta.url);

// Native / binary runtime packages that cannot be inlined into a single CJS file.
const EXTERNAL_RUNTIME_PACKAGES = ['koffi', '@vscode/ripgrep', '@codingcode/process-sandbox'];

await build({
  entryPoints: [resolve(root, 'src/cli.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: resolve(root, 'dist/cli.bundle.cjs'),
  external: ['pino-pretty', 'playwright-core', ...EXTERNAL_RUNTIME_PACKAGES],
  splitting: false,
  sourcemap: true,
  minify: false,
  define: {
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  logOverride: {
    'commonjs-variable-in-esm': 'silent',
  },
});

function packageDirOf(pkgName, extraPaths = []) {
  const resolvedEntry = require.resolve(pkgName, {
    paths: [
      root,
      resolve(root, '../fs'),
      resolve(root, '../sandbox'),
      resolve(root, '../../..'),
      ...extraPaths,
    ],
  });
  let dir = dirname(resolvedEntry);
  while (true) {
    if (existsSync(resolve(dir, 'package.json'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) throw new Error(`Could not locate package.json for ${pkgName}`);
    dir = parent;
  }
}

const runtimeNodeModules = resolve(root, 'dist/runtime-node_modules');
rmSync(runtimeNodeModules, { recursive: true, force: true });
mkdirSync(runtimeNodeModules, { recursive: true });

const processSandboxDir = packageDirOf('@codingcode/process-sandbox');
for (const pkg of EXTERNAL_RUNTIME_PACKAGES) {
  const srcDir = packageDirOf(pkg, [processSandboxDir]);
  const destDir = resolve(runtimeNodeModules, pkg);
  mkdirSync(dirname(destDir), { recursive: true });
  cpSync(srcDir, destDir, {
    recursive: true,
    dereference: true,
    filter: (p) => !p.includes(`${resolve(srcDir, 'node_modules')}`),
  });
  if (!existsSync(destDir)) {
    throw new Error(`Failed to stage runtime package ${pkg}`);
  }
}

console.log('Backend bundle written to dist/cli.bundle.cjs with staged runtime packages');
