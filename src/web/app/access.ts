/** The panels about who gets in: signing in, adding this device, and the list of devices. */

import type { DeviceInfo, DevicesAnswer } from '../protocol.js';
import { el } from './dom.js';
import { addThisDevice, guessName, signIn } from './passkey.js';

const COPIED_MS = 2000;

function button(text: string, press: () => void, className = ''): HTMLButtonElement {
  const made = el('button', className, text) as HTMLButtonElement;
  made.type = 'button';
  made.addEventListener('click', press);
  return made;
}

/** A button that does something which can go wrong, and says so under it. */
function step(text: string, work: () => Promise<void>): { button: HTMLButtonElement; problem: HTMLElement } {
  const problem = el('p', 'problem');
  problem.setAttribute('role', 'alert');
  const made = button(text, () => {
    made.disabled = true;
    problem.textContent = '';
    work().catch((err: unknown) => {
      problem.textContent = err instanceof Error ? err.message : 'It went wrong.';
      made.disabled = false;
      made.focus();
    });
  }, 'main');
  return { button: made, problem };
}

/** For a browser that isn't in. `done` once it is. */
export function signInPanel(done: () => void): HTMLElement {
  const go = step('Sign in with a passkey', async () => {
    await signIn();
    done();
  });
  return el('div', 'panel access',
    el('h2', '', 'TeleCoder'),
    go.button, go.problem,
    el('p', '', 'A new device? Run ', el('code', '', 'telecoder web add-device'), ' on the server, or use ',
      el('b', '', 'Devices'), ' in the app on one that is signed in. Then open the link it gives you on this device.'));
}

/** For a browser that came with an add-device link. */
export function addPanel(code: string, done: () => void): HTMLElement {
  const name = el('input') as HTMLInputElement;
  name.value = guessName();
  name.maxLength = 60;
  name.setAttribute('aria-label', 'Name of this device');
  const go = step('Add this device', async () => {
    await addThisDevice(code, name.value);
    done();
  });
  name.addEventListener('keydown', (event) => { if (event.key === 'Enter' && !event.isComposing) go.button.click(); });
  return el('div', 'panel access',
    el('h2', '', 'Add this device'),
    el('p', '', 'It makes a passkey: you open the app with your fingerprint, your face or the PIN of this device. '
      + 'Whoever can do that can read all your conversations and have Claude do things on your server.'),
    name, go.button, go.problem);
}

export interface DevicesCalls {
  list: () => Promise<DevicesAnswer>;
  invite: () => Promise<{ link: string; minutes: number }>;
  remove: (id: string) => Promise<void>;
  signOut: () => void;
}

/** Which devices can get in at the address on the internet. */
export function devicesPanel(calls: DevicesCalls): HTMLElement {
  const about = el('p', '', 'Loading…');
  const problem = el('p', 'problem');
  problem.setAttribute('role', 'alert');
  const rows = el('div', 'commands');
  const fresh = el('div', 'fresh');
  const foot = el('div', 'buttons');
  const attempt = (work: Promise<void>) => {
    problem.textContent = '';
    work.catch((err: unknown) => { problem.textContent = err instanceof Error ? err.message : 'It went wrong.'; });
  };

  const rowOf = ({ id, name, addedAt, signedInAt, here }: DeviceInfo) => {
    let sure = false;
    const remove = button('Remove', () => {
      if (sure) {
        attempt(calls.remove(id).then(show));
        return;
      }
      sure = true;
      remove.textContent = here ? 'Remove this device?' : 'Really remove?';
      remove.classList.add('sure');
    });
    remove.setAttribute('aria-label', `Remove ${name}`);
    const day = (at: number) => new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
    const when = `Added ${day(addedAt)}, last signed in ${day(signedInAt)}`;
    return el('div', 'command device', el('span', '', el('b', '', name), here ? ' (this one)' : '', el('small', '', when)), remove);
  };

  const invite = async () => {
    const { link, minutes } = await calls.invite();
    const copy = button('Copy', () => {
      void navigator.clipboard.writeText(link).then(() => {
        copy.textContent = 'Copied';
        setTimeout(() => { copy.textContent = 'Copy'; }, COPIED_MS);
      });
    });
    const shown = el('input') as HTMLInputElement;
    shown.readOnly = true;
    shown.value = link;
    shown.setAttribute('aria-label', 'Link for the new device');
    shown.addEventListener('focus', () => shown.select());
    fresh.replaceChildren(
      el('p', '', `Open this on the new device within ${minutes} minutes. It works once, for whoever opens it, so send it only to yourself.`),
      el('div', 'link', shown, copy));
  };

  async function show(): Promise<void> {
    const { address, devices } = await calls.list();
    about.textContent = address
      ? `These can open the app at ${address}. One you remove is out at once, in every browser that uses its passkey.`
      : 'The app has no address on the internet, so it only opens through the SSH tunnel. WEB_URL in the .env on the server gives it one.';
    rows.replaceChildren(...devices.map(rowOf));
    foot.replaceChildren(
      ...(address ? [button('Add a device', () => attempt(invite()), 'main')] : []),
      button('Sign out here', calls.signOut));
  }
  attempt(show());
  return el('div', 'panel access devices', el('h2', '', 'Devices'), about, rows, fresh, problem, foot);
}
