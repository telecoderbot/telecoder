/**
 * Claude Code's own slash commands and their aliases, as the installed CLI
 * has them (2.1.330), for telling one from a typo of a bot command.
 *
 * The probe in available-commands.ts reads the list a headless `claude -p`
 * reports, which holds only what works headless: interactive-only commands
 * (`/export`, `/hooks`, `/theme`, `/cd`…) and every alias (`/rc`, `/peers`)
 * are missing from it, and the typo fallback took them for a misspelt bot
 * command (`/export` → "did you mean /effort"). This list fills that gap. A
 * name it lacks still reaches Claude Code, through the fallback's "as typed"
 * button, so a stale list costs a tap, not the command.
 *
 * Refresh it from the binary (`readlink -f "$(command -v claude)"`): the name
 * and aliases of every command object in it, `{type:"local"|"local-jsx"|
 * "prompt", name:"…", …}`, in either key order. The description is a string
 * on most and a getter on some (`/restart`, `/passes`), so match on the type
 * and the name, not on it.
 */
export const CLAUDE_CODE_COMMAND_NAMES: ReadonlySet<string> = new Set([
  'access', 'add-dir', 'advisor', 'agents', 'allowed-tools', 'android', 'app',
  'artifacts', 'auto-mode-setup', 'autocompact', 'autofix-pr', 'background',
  'bashes', 'bg', 'branch', 'break-reminder', 'breaks', 'brief', 'btw', 'bug',
  'cd', 'checkpoint', 'chrome', 'clear', 'cloud-plugins', 'color', 'compact',
  'config', 'context', 'continue', 'copy', 'cost', 'daemon', 'design-consent',
  'design-login', 'design-revoke', 'desktop', 'diff', 'doctor', 'downtime',
  'effort', 'exit', 'export', 'extra-usage', 'fast', 'feedback', 'focus',
  'fork', 'goal', 'heapdump', 'help', 'hooks', 'ide', 'import', 'init',
  'insights', 'install', 'install-github-app', 'install-slack-app', 'ios',
  'keybindings', 'list-agents', 'login', 'logout', 'loop', 'loops',
  'marketplace', 'mcp', 'memory', 'memory-pause', 'mobile', 'model', 'name',
  'new', 'output-style', 'passes', 'pause-memory', 'peers', 'permissions',
  'plan', 'plugin', 'plugins', 'powerup', 'privacy-settings',
  'pro-trial-expired', 'proactive', 'project', 'quit', 'radio',
  'rate-limit-options', 'rc', 'recap', 'release-notes', 'reload-plugins',
  'reload-skills', 'remote', 'remote-control', 'remote-env', 'rename', 'reset',
  'restart', 'resume', 'review', 'rewind', 'sandbox', 'scroll-speed',
  'session', 'settings', 'setup-bedrock', 'setup-vertex',
  'share', 'skill-doctor', 'skills', 'stats', 'status', 'statusline',
  'stickers', 'stop', 'subtask', 'tasks', 'team-onboarding', 'teleport',
  'terminal-setup', 'theme', 'toggle-memory', 'tp', 'tui', 'ultraplan',
  'ultrareview', 'undo', 'update', 'upgrade', 'usage', 'usage-credits',
  'use-case', 'version', 'voice', 'web-setup', 'wellbeing',
  'workflow-launch-exec', 'workflows',
]);

/**
 * The ones of those worth offering while somebody types, with what they do: they
 * work in a terminal only, so Claude Code doesn't list them to a program that asks
 * (described-commands.ts). Their dialogs open in the chat as any other does.
 */
export const TERMINAL_COMMANDS: ReadonlyArray<{ name: string; description: string; hint?: string }> = [
  { name: 'add-dir', description: 'Add a working directory', hint: '<path>' },
  { name: 'cd', description: 'Move this conversation to another directory', hint: '<path>' },
  { name: 'diff', description: 'View uncommitted changes and per-turn diffs' },
  { name: 'hooks', description: 'View hook configurations for tool events' },
  { name: 'memory', description: 'Edit CLAUDE.md files and other memory' },
  { name: 'permissions', description: 'Manage allow and deny tool permission rules' },
  { name: 'plan', description: 'Plan before changing anything' },
  { name: 'plugin', description: 'Manage Claude Code plugins' },
  { name: 'release-notes', description: 'View release notes' },
  { name: 'skills', description: 'List available skills' },
  { name: 'status', description: 'Show version, model, account and connections' },
  { name: 'workflows', description: 'Browse running and completed workflows' },
];
