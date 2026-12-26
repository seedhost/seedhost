/**
 * Node reports every connection problem of a request as the bare words "fetch failed". This turns that into what
 * happened and what to do, naming the site when the cause says which one. Every other error passes through unchanged.
 */
interface Cause { message?: unknown; code?: unknown; hostname?: unknown; cause?: unknown; errors?: unknown }

function causes(error: unknown): Cause[] {
  const found: Cause[] = [];
  const visit = (value: unknown, depth: number): void => {
    if (!value || typeof value !== 'object' || depth > 5) return;
    const cause = value as Cause;
    found.push(cause);
    visit(cause.cause, depth + 1);
    if (Array.isArray(cause.errors)) for (const inner of cause.errors.slice(0, 4)) visit(inner, depth + 1);
  };
  visit(error, 0);
  return found;
}

export function plainMessage(error: unknown): string {
  const message = String((error as Cause | null)?.message ?? error);
  if (!/fetch failed/i.test(message)) return message;
  if (message.trim().toLowerCase() !== 'fetch failed') return message.replace(/fetch failed/gi, 'no connection');
  const chain = causes(error);
  const host = chain.map(cause => cause.hostname).find((name): name is string => typeof name === 'string' && /^[a-z0-9.-]{1,253}$/i.test(name));
  if (chain.some(cause => /CERT|SELF_SIGNED|UNABLE_TO_VERIFY/.test(String(cause.code ?? '')))) {
    return `The secure connection to ${host ?? 'the download site'} was refused. Check this PC’s date and time, and any antivirus or network that inspects web traffic, then try again.`;
  }
  return `Seed Hosting couldn’t reach ${host ?? 'the internet'}. Check this PC’s internet connection, then try again.`;
}

/** The same error, with its message in plain words when it was a failed connection. */
export function inPlainWords(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const message = plainMessage(error);
  if (message === error.message) return error;
  const { code } = error as { code?: unknown };
  return Object.assign(new Error(message, { cause: error }), typeof code === 'string' ? { code } : {});
}

/** Why the app won't open without the system's own key storage, and what to install. */
export function keyStoreMissing(platform: string): string {
  if (platform !== 'linux') return 'Seed Hosting keeps this PC’s keys in the system’s protected storage, which isn’t available right now. Sign out of this PC, sign in again, and reopen Seed Hosting.';
  return 'Seed Hosting keeps this PC’s keys in the system’s keyring, and this PC has none running.\n\nInstall GNOME Keyring in a terminal:\nUbuntu, Debian or Mint: sudo apt install gnome-keyring\nFedora: sudo dnf install gnome-keyring\nArch: sudo pacman -S gnome-keyring\n\nThen sign out, sign in again, and reopen Seed Hosting. KDE’s KWallet works too.';
}
