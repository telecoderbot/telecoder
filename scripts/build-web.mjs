/**
 * Builds the web app (`telecoder web`) into dist/web, or the directory given:
 * its modules with tsc, which the browser loads as they are, and the page,
 * style and icon as files.
 */

import { execFileSync } from 'child_process';
import { cpSync } from 'fs';
import { createRequire } from 'module';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? join(root, 'dist', 'web'));
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

execFileSync(process.execPath, [tsc, '-p', join(root, 'src', 'web', 'app'), '--outDir', out], { stdio: 'inherit' });
cpSync(join(root, 'src', 'web', 'static'), join(out, 'static'), { recursive: true });
