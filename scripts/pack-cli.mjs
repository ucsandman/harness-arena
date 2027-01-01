import { cpSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { URL } from 'node:url';
import { fileURLToPath } from 'node:url';

// npm cannot install workspace:* from a tarball. Ship only built internal
// packages and let npm resolve their normal registry dependencies.
const root = fileURLToPath(new URL('../', import.meta.url));
const stage = mkdtempSync(join(tmpdir(), 'arena-pack-'));
const bundled = new Map();
function copyPackage(dir, dest) {
  const src = join(root, 'packages', dir);
  const pkg = JSON.parse(readFileSync(join(src, 'package.json'), 'utf8'));
  mkdirSync(dest, { recursive: true });
  cpSync(join(src, 'dist'), join(dest, 'dist'), { recursive: true });
  cpSync(join(root, 'LICENSE'), join(dest, 'LICENSE'));
  if (dir === 'adapters')
    cpSync(join(src, 'fixtures', 'fake'), join(dest, 'fixtures', 'fake'), { recursive: true });
  delete pkg.scripts;
  delete pkg.devDependencies;
  for (const [name, range] of Object.entries(pkg.dependencies ?? {})) {
    if (!range.startsWith('workspace:')) continue;
    if (!name.startsWith('@harness-arena/')) throw new Error(name);
    if (!bundled.has(name)) {
      bundled.set(name, copyPackage(name.split('/')[1], join(stage, 'node_modules', name)));
    }
    pkg.dependencies[name] = bundled.get(name).version;
  }
  if (dir === 'cli') {
    cpSync(join(src, 'README.md'), join(dest, 'README.md'));
    pkg.bundledDependencies = [...bundled.keys()];
    pkg.engines = { node: '>=22' };
    for (const [name, dep] of bundled) {
      pkg.dependencies[name] = dep.version;
      // npm skips dependency resolution inside a bundled package.
      for (const [key, range] of Object.entries(dep.dependencies ?? {})) {
        if (bundled.has(key)) continue;
        if (pkg.dependencies[key] && pkg.dependencies[key] !== range) throw new Error(key);
        pkg.dependencies[key] = range;
      }
    }
  }
  writeFileSync(join(dest, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  return pkg;
}
const cli = copyPackage('cli', stage);
execFileSync(process.execPath, [process.env.npm_execpath, 'pack', '--ignore-scripts'], {
  cwd: stage,
  stdio: 'inherit',
});
const tarball = `${cli.name}-${cli.version}.tgz`;
cpSync(join(stage, tarball), join(root, tarball));
