/**
 * Builds the web app (`telecoder web`) into dist/web, or the directory given:
 * its modules with tsc, which the browser loads as they are, and the page,
 * style and icon as files.
 *
 * The last thing `npm run build` does is run this, and the last thing this does
 * is copy the build's stamp in there. So once the two are the same, the build is
 * done, and a `telecoder web` that runs can start again on it (utils/build-info.ts).
 */

import { execFileSync } from 'child_process';
import { cpSync, existsSync, rmSync } from 'fs';
import { createRequire } from 'module';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const out = resolve(process.argv[2] ?? join(root, 'dist', 'web'));
const stamp = join(root, 'dist', 'build-info.json');
const finished = join(out, 'build-info.json');
const tsc = createRequire(import.meta.url).resolve('typescript/bin/tsc');

rmSync(finished, { force: true });
execFileSync(process.execPath, [tsc, '-p', join(root, 'src', 'web', 'app'), '--outDir', out], { stdio: 'inherit' });
cpSync(join(root, 'src', 'web', 'static'), join(out, 'static'), { recursive: true });
if (existsSync(stamp)) cpSync(stamp, finished);
