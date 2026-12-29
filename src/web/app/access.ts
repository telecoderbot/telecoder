/** The panels about who gets in: signing in, choosing the password, and the list of who is in. */

import type { DeviceInfo, DevicesAnswer, NewLoginAnswer } from '../protocol.js';
import { el } from './dom.js';
import { guessName, newLogin, setLogin, signIn } from './login.js';

const SVG = 'http://www.w3.org/2000/svg';
/** The server has the last word on it (web/login.ts). */
const MIN_PASSWORD = 12;

function button(text: string, press: () => void): HTMLButtonElement {
  const made = el('button', '', text) as HTMLButtonElement;
  made.type = 'button';
  made.addEventListener('click', press);
  return made;
}

type FieldSettings = Partial<Record<'type' | 'name' | 'autocomplete' | 'inputMode' | 'pattern' | 'title', string>>;

function field(label: string, settings: FieldSettings): { row: HTMLElement; input: HTMLInputElement } {
  const input = Object.assign(el('input') as HTMLInputElement, { required: true, ...settings });
  return { row: el('label', '', label, input), input };
}

const passwordField = (label: string, autocomplete: 'current-password' | 'new-password') => field(label, { type: 'password', name: 'password', autocomplete });
const digitsField = () => field('Code from your authenticator app', {
  name: 'digits', autocomplete: 'one-time-code', inputMode: 'numeric', pattern: '\\s*[0-9]{3}\\s?[0-9]{3}\\s*', title: 'The six digits it shows now',
});

/** Password managers keep a password with a name, and find it again by that. */
function nameForManagers(): HTMLElement {
  const input = Object.assign(el('input') as HTMLInputElement, { type: 'text', name: 'username', autocomplete: 'username', value: 'TeleCoder', readOnly: true });
  input.hidden = true;
  return input;
}

/** A real form, so that password managers know it. `work` can fail, and what it says then shows. */
function form(title: string, submit: string, work: () => Promise<void>, ...content: Array<HTMLElement | string>): HTMLElement {
  const problem = el('p', 'problem');
  problem.setAttribute('role', 'alert');
  const go = el('button', 'main', submit) as HTMLButtonElement;
  go.type = 'submit';
  const made = el('form', 'panel access', el('h2', '', title), nameForManagers(), ...content, problem, go) as HTMLFormElement;
  made.addEventListener('submit', (event) => {
    event.preventDefault();
    if (go.disabled) return;
    go.disabled = true;
    problem.textContent = '';
    work().catch((err: unknown) => {
      problem.textContent = err instanceof Error ? err.message : 'It went wrong.';
      go.disabled = false;
      // Most often it's this one, and it's a new one by now anyhow.
      const digits = made.querySelector<HTMLInputElement>('[name=digits]');
      digits?.focus();
      digits?.select();
    });
  });
  return made;
}

/** For a browser that isn't in. `done` once it is. */
export function signInPanel(done: () => void): HTMLElement {
  const password = passwordField('Password', 'current-password');
  const digits = digitsField();
  const made = form('TeleCoder', 'Sign in', async () => {
    await signIn({ password: password.input.value, digits: digits.input.value, name: guessName() });
    done();
  }, password.row, digits.row);
  made.append(el('p', 'hint', 'No password yet, or lost it or your phone? Run ', el('code', '', 'telecoder web set-login'), ' on the server.'));
  return made;
}

function qrCode(rows: string[]): Element {
  const picture = document.createElementNS(SVG, 'svg');
  picture.setAttribute('viewBox', `0 0 ${rows.length} ${rows.length}`);
  picture.setAttribute('class', 'qr');
  picture.setAttribute('role', 'img');
  picture.setAttribute('aria-label', 'QR code for the authenticator app');
  const dark = document.createElementNS(SVG, 'path');
  dark.setAttribute('d', rows.flatMap((row, y) => [...row].flatMap((square, x) => (square === '#' ? [`M${x} ${y}h1v1h-1z`] : []))).join(''));
  picture.append(dark);
  return picture;
}

/** For a browser that came with a set-login link: choose a password, and connect an authenticator app. */
export function setLoginPanel(code: string, done: () => void): HTMLElement {
  const panel = el('div', 'panel access', el('h2', '', 'Set up signing in'), el('p', '', 'Loading…'));
  const show = (fresh: NewLoginAnswer) => {
    const password = passwordField(`Password, ${MIN_PASSWORD} characters or more`, 'new-password');
    password.input.minLength = MIN_PASSWORD;
    const again = passwordField('The same password again', 'new-password');
    const digits = digitsField();
    const link = el('a', '', 'open it in the app') as HTMLAnchorElement;
    link.href = fresh.uri;
    const app = el('div', 'connect', el('p', '', 'Scan this with an authenticator app, like Aegis, Google Authenticator or the one in your password manager. On your phone, ',
      link, '. Or type this key there: ', el('code', '', fresh.secret.replace(/(.{4})(?=.)/g, '$1 '))));
    app.prepend(qrCode(fresh.qr));
    const made = form('Set up signing in', 'Save and sign in', async () => {
      if (password.input.value !== again.input.value) throw new Error('The two passwords differ.');
      await setLogin({ code, secret: fresh.secret, password: password.input.value, digits: digits.input.value, name: guessName() });
      done();
    }, el('p', '', 'Whoever signs in can read all your conversations and have Claude do things on your server, so take a password you use nowhere else.'),
    password.row, again.row, app, digits.row);
    panel.replaceWith(made);
    password.input.focus();
  };
  newLogin(code).then(show, (err: unknown) => { panel.lastElementChild!.textContent = err instanceof Error ? err.message : 'It went wrong.'; });
  return panel;
}

export interface DevicesCalls {
  list: () => Promise<DevicesAnswer>;
  remove: (id: string) => Promise<void>;
  signOut: () => void;
}

/** Which browsers are signed in at the address on the internet. */
export function devicesPanel(calls: DevicesCalls): HTMLElement {
  const about = el('p', '', 'Loading…');
  const problem = el('p', 'problem');
  problem.setAttribute('role', 'alert');
  const rows = el('div', 'commands');
  const foot = el('div', 'buttons');
  const attempt = (work: Promise<void>) => {
    problem.textContent = '';
    work.catch((err: unknown) => { problem.textContent = err instanceof Error ? err.message : 'It went wrong.'; });
  };

  const rowOf = ({ id, name, signedInAt, usedAt, here }: DeviceInfo) => {
    const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const about = el('span', '', el('b', '', name), here ? ' (this one)' : '', el('small', '', `Signed in ${day(signedInAt)}, last used ${day(usedAt)}`));
    if (here) return el('div', 'command device', about);
    const remove = button('Sign out', () => attempt(calls.remove(id).then(show)));
    remove.setAttribute('aria-label', `Sign out ${name}`);
    return el('div', 'command device', about, remove);
  };

  async function show(): Promise<void> {
    const { address, devices } = await calls.list();
    about.textContent = address
      ? `These are signed in at ${address}. If one isn't yours, sign it out and run "telecoder web set-login" on the server for a new password.`
      : 'The app has no address on the internet, so it only opens through the SSH tunnel. WEB_URL in the .env on the server gives it one.';
    rows.replaceChildren(...devices.map(rowOf));
    foot.replaceChildren(button('Sign out here', calls.signOut));
  }
  attempt(show());
  return el('div', 'panel access devices', el('h2', '', 'Devices'), about, rows, problem, foot);
}
