/**
 * Extra MCP servers beside ours in the spawn's arguments.
 *
 * On a bot with guests the spawn passes `--strict-mcp-config`, and this file is
 * then the ONLY way another server reaches the bot's agent — a `claude mcp add`
 * entry is stored and then discarded at spawn, which looks exactly like a broken
 * server until you read the flags. What matters here is that the opt-in works,
 * that a bad file cannot stop the bot starting, that nothing can displace the
 * bot's own tools, and that what is in the file stays out of the arguments.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const { config } = await import('../../src/config.js');
const { extraMcpServersJson, mcpConfigArgs } = await import('../../src/claude/pty-spawn-config.js');

const original = config.EXTRA_MCP_CONFIG;
let dir: string;

/** The servers claude ends up with: of a name that is there twice, it takes the last. */
function servers(args = mcpConfigArgs({})): Record<string, unknown> {
	const [flag, ...configs] = args;
	expect(flag).toBe('--mcp-config');
	return Object.assign({}, ...configs.map((one) => JSON.parse(one.startsWith('{') ? one : fs.readFileSync(one, 'utf8')).mcpServers));
}

function write(name: string, contents: string): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, contents);
	return file;
}

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-mcp-'));
	vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
	(config as { EXTRA_MCP_CONFIG?: string }).EXTRA_MCP_CONFIG = original;
	fs.rmSync(dir, { recursive: true, force: true });
	vi.restoreAllMocks();
});

describe('mcpConfigArgs', () => {
	it('carries only our own server when nothing extra is configured', () => {
		(config as { EXTRA_MCP_CONFIG?: string }).EXTRA_MCP_CONFIG = undefined;
		expect(Object.keys(servers())).toEqual(['telecoder-tools']);
	});

	it('adds the servers the file names', () => {
		(config as { EXTRA_MCP_CONFIG?: string }).EXTRA_MCP_CONFIG = write(
			'extra.json',
			JSON.stringify({
				mcpServers: { 'sjs-dev': { type: 'http', url: 'https://example.test/api/mcp' } },
			}),
		);

		const merged = servers();
		expect(Object.keys(merged).sort()).toEqual(['sjs-dev', 'telecoder-tools']);
		expect(merged['sjs-dev']).toEqual({ type: 'http', url: 'https://example.test/api/mcp' });
	});

	it('names the file, so a token in it is not in the arguments', () => {
		const withToken = (token: string) => write('token.json', JSON.stringify({
			mcpServers: { 'sjs-dev': { type: 'http', url: 'https://example.test/api/mcp', headers: { Authorization: `Bearer ${token}` } } },
		}));
		const file = withToken('first-token');
		(config as { EXTRA_MCP_CONFIG?: string }).EXTRA_MCP_CONFIG = path.relative(process.cwd(), file);

		const args = mcpConfigArgs({});
		expect(args[1]).toBe(file);
		expect(args.join(' ')).not.toContain('first-token');
		// Another token makes for another launch, although the arguments stay the same.
		const before = extraMcpServersJson();
		withToken('second-token');
		expect(mcpConfigArgs({})).toEqual(args);
		expect(extraMcpServersJson()).not.toBe(before);
	});

	it('never lets an extra config displace our own tools', () => {
		// The one server whose absence has no visible failure mode: the bot simply
		// stops being able to answer, with nothing in the transcript to say why.
		(config as { EXTRA_MCP_CONFIG?: string }).EXTRA_MCP_CONFIG = write(
			'clash.json',
			JSON.stringify({ mcpServers: { 'telecoder-tools': { command: 'not-ours' } } }),
		);

		expect(servers()['telecoder-tools']).toMatchObject({ command: 'node' });
	});

	it('starts anyway when the file is missing', () => {
		(config as { EXTRA_MCP_CONFIG?: string }).EXTRA_MCP_CONFIG = path.join(dir, 'absent.json');
		expect(Object.keys(servers())).toEqual(['telecoder-tools']);
	});

	it('starts anyway when the file is not JSON, or is the wrong shape', () => {
		(config as { EXTRA_MCP_CONFIG?: string }).EXTRA_MCP_CONFIG = write('bad.json', '{ nope');
		expect(Object.keys(servers())).toEqual(['telecoder-tools']);

		(config as { EXTRA_MCP_CONFIG?: string }).EXTRA_MCP_CONFIG = write(
			'shape.json',
			JSON.stringify({ mcpServers: [] }),
		);
		expect(Object.keys(servers())).toEqual(['telecoder-tools']);
	});
});
