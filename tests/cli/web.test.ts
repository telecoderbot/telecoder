import { describe, expect, it } from 'vitest';
import { appLink, tunnelCommand } from '../../src/cli/commands/web.js';

describe('telecoder web', () => {
  it('prints a tunnel that stays on the browser\'s own computer, and fails when the port is taken', () => {
    const command = tunnelCommand('/home/you/.telecoder/web.sock');
    // Without an address ssh follows GatewayPorts, which can open the port to the network.
    expect(command).toContain(' -L localhost:8722:/home/you/.telecoder/web.sock ');
    expect(command).toContain(' -o ExitOnForwardFailure=yes ');
  });

  it('puts the key behind the #, which a browser sends to nobody', () => {
    expect(appLink('abc')).toBe('http://localhost:8722/#abc');
  });
});
