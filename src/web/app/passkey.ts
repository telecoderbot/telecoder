/** Getting in with a passkey, where the app has an address on the internet. */

import type { AddPasskeyRequest, NewPasskeyChallenge, PasskeyChallenge, UsePasskeyRequest } from '../protocol.js';

/** ES256, Ed25519 and RS256: between them every device has one. The server takes these (web/passkey.ts). */
const SIGNATURES = [-7, -8, -257];

/** What went wrong, for the user. */
export class SignInError extends Error {}

async function ask<T>(path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  } catch {
    throw new SignInError('No connection to the server.');
  }
  if (!response.ok) throw new SignInError(await response.text() || `The server said ${response.status}.`);
  return response.json() as Promise<T>;
}

const toText = (data: ArrayBuffer) => btoa(Array.from(new Uint8Array(data), (byte) => String.fromCharCode(byte)).join(''))
  .replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '');
const toBytes = (text: string) => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0));

/** Have the device do its part. The browser's own words for what went wrong are for developers. */
async function device(work: () => Promise<Credential | null>): Promise<PublicKeyCredential> {
  if (!window.PublicKeyCredential) throw new SignInError('This browser has no passkeys.');
  try {
    const made = await work();
    if (made) return made as PublicKeyCredential;
  } catch (err) {
    const { name } = err as DOMException;
    if (name === 'InvalidStateError') throw new SignInError('This device has a passkey for the app already. Sign in with it.');
    if (name !== 'NotAllowedError' && name !== 'AbortError') throw new SignInError(`This device can't do it: ${(err as Error).message}`);
  }
  throw new SignInError('It was cancelled, or took too long.');
}

export async function signIn(): Promise<void> {
  const { challenge, hostname } = await ask<PasskeyChallenge>('/api/passkey');
  const used = await device(() => navigator.credentials.get({
    publicKey: { challenge: toBytes(challenge), rpId: hostname, userVerification: 'required' },
  }));
  const { clientDataJSON, authenticatorData, signature } = used.response as AuthenticatorAssertionResponse;
  await ask('/api/passkey/use', {
    id: toText(used.rawId), clientData: toText(clientDataJSON), deviceData: toText(authenticatorData), signature: toText(signature),
  } satisfies UsePasskeyRequest);
}

/** Make a passkey on this device, with the code from an add-device link. */
export async function addThisDevice(code: string, name: string): Promise<void> {
  const { challenge, hostname, user, known } = await ask<NewPasskeyChallenge>('/api/passkey/new', { code });
  const made = await device(() => navigator.credentials.create({
    publicKey: {
      challenge: toBytes(challenge),
      rp: { id: hostname, name: 'TeleCoder' },
      user: { id: toBytes(user), name: 'TeleCoder', displayName: 'TeleCoder' },
      pubKeyCredParams: SIGNATURES.map((alg) => ({ type: 'public-key', alg })),
      excludeCredentials: known.map((id) => ({ type: 'public-key', id: toBytes(id) })),
      // It is found without a name to type, and only works after a fingerprint, face or PIN.
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'required' },
      attestation: 'none',
    },
  }));
  const response = made.response as AuthenticatorAttestationResponse;
  const publicKey = response.getPublicKey?.();
  if (!publicKey) throw new SignInError('This browser is too old for the passkey it made.');
  await ask('/api/passkey/add', {
    code, name, id: toText(made.rawId), clientData: toText(response.clientDataJSON), deviceData: toText(response.getAuthenticatorData()), publicKey: toText(publicKey),
  } satisfies AddPasskeyRequest);
}

/** What to call this device, to begin with. */
export function guessName(agent = navigator.userAgent): string {
  const find = (names: Array<[RegExp, string]>) => names.find(([pattern]) => pattern.test(agent))?.[1];
  const browser = find([[/Edg/, 'Edge'], [/Firefox|FxiOS/, 'Firefox'], [/Chrome|CriOS/, 'Chrome'], [/Safari/, 'Safari']]);
  const system = find([[/iPhone/, 'iPhone'], [/iPad/, 'iPad'], [/Android/, 'Android'], [/Mac OS/, 'Mac'], [/Windows/, 'Windows'], [/Linux/, 'Linux']]);
  return [browser ?? 'Browser', system].filter(Boolean).join(' on ');
}
