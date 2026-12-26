// Where the end-to-end runs keep things. Everything a run makes lives under
// BASE, which is wiped and rebuilt as needed; the account's secrets live in
// e2e/.session (gitignored) and are never copied out of it.
import path from 'node:path';

export const E2E_DIR = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
export const REPO = path.dirname(E2E_DIR);
export const SESSION = path.join(E2E_DIR, '.session');

// Under /tmp, which Claude Code already trusts, so a fresh project there gets no
// trust dialog. Outside the repo, so Claude doesn't read TeleCoder's own CLAUDE.md.
export const BASE = process.env.E2E_BASE || '/tmp/telecoder-e2e';
export const BUILD = path.join(BASE, 'build');
export const CONFIG = path.join(BASE, 'config');
export const PROJECTS = path.join(BASE, 'projects');
export const SANDBOX = path.join(PROJECTS, 'sandbox');
export const RUNS = path.join(BASE, 'runs');
/** A bot that crashes on demand does so when this file turns up (crash-on-demand.mjs). */
export const CRASH = path.join(CONFIG, 'crash');

// The test account (the demo account), as the bot sees it.
export const USER_ID = 9063134386;
