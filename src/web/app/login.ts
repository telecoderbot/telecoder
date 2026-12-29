/** Getting in with a password and a code, where the app has an address on the internet. */

import type { LoginRequest, NewLoginAnswer, SetLoginRequest } from '../protocol.js';

/** What went wrong, for the user. */
export class LoginError extends Error {}

async function ask<T>(path: string, body: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new LoginError('No connection to the server.');
  }
  if (!response.ok) throw new LoginError(await response.text() || `The server said ${response.status}.`);
  return response.json() as Promise<T>;
}

export const signIn = (login: LoginRequest) => ask('/api/login', login);
export const newLogin = (code: string) => ask<NewLoginAnswer>('/api/login/new', { code });
export const setLogin = (login: SetLoginRequest) => ask('/api/login/set', login);

/** What to call this browser in the list. */
export function guessName(agent = navigator.userAgent): string {
  const find = (names: Array<[RegExp, string]>) => names.find(([pattern]) => pattern.test(agent))?.[1];
  const browser = find([[/Edg/, 'Edge'], [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']]);
  const system = find([[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Mac OS/, 'Mac'], [/Windows/, 'Windows'], [/Linux/, 'Linux']]);
  return [browser ?? 'Browser', system].filter(Boolean).join(' on ');
}
