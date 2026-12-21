/** Ties auth.ts / totp.ts to the app: config, cookies, replay state. */
import type { Cookies } from '@sveltejs/kit';
import { createSession, sessionCookieName, sessionKey, verifyPassword, verifySession } from './auth.ts';
import { serverConfig } from './config.ts';
import { getDb } from './db.ts';
import { base32Decode, verifyTotp } from './totp.ts';

type Ready = { passwordHash: string; sessionSecret: string; totpSecret: string };

/** All three secrets present and sane. If not, the site refuses to serve (fail closed). */
export function authConfig(): Ready | null {
  const { passwordHash, sessionSecret, totpSecret } = serverConfig;
  if (!passwordHash || !sessionSecret || !totpSecret) return null;
  if (sessionSecret.length < 32) return null;
  try {
    if (base32Decode(totpSecret).length < 16) return null;
  } catch {
    return null;
  }
  return { passwordHash, sessionSecret, totpSecret };
}

const key = (c: Ready) => sessionKey(c.sessionSecret, c.passwordHash, c.totpSecret);
const https = (url: URL) => url.protocol === 'https:';

export function isAuthenticated(cookies: Cookies, url: URL): boolean {
  const c = authConfig();
  return !!c && verifySession(cookies.get(sessionCookieName(https(url))), key(c));
}

export function startSession(cookies: Cookies, url: URL) {
  const c = authConfig()!;
  cookies.set(sessionCookieName(https(url)), createSession(key(c), serverConfig.sessionDays), {
    path: '/',
    httpOnly: true,
    // Lax, not Strict: Android starts the installed app (and links from other apps open the site)
    // as a navigation from outside, and a Strict cookie isn't sent on those, so the app landed on
    // the sign-in page with a perfectly good session. Lax still withholds the cookie from other
    // sites' POSTs and background requests, and SvelteKit's origin check guards form posts too.
    // Every GET is read-only; sign-out is a POST.
    sameSite: 'lax',
    secure: https(url),
    maxAge: serverConfig.sessionDays * 86_400,
  });
}

export function endSession(cookies: Cookies, url: URL) {
  cookies.delete(sessionCookieName(https(url)), { path: '/', secure: https(url) });
}

/**
 * Check password and code together. Both are always evaluated, and the caller gets a single
 * yes/no, so a response never reveals which one was wrong. A code can only be used once.
 */
export function checkCredentials(password: string, code: string): boolean {
  const c = authConfig();
  if (!c) return false;
  const db = getDb();
  const lastRow = db.prepare("SELECT value FROM auth_state WHERE key = 'totp_last_step'").get() as
    | { value: string }
    | undefined;
  const passwordOk = password.length > 0 && verifyPassword(password, c.passwordHash);
  const step = verifyTotp(c.totpSecret, code, { afterStep: lastRow ? Number(lastRow.value) : undefined });
  if (!passwordOk || step === null) return false;
  db.prepare(
    "INSERT INTO auth_state (key, value, ts) VALUES ('totp_last_step', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, ts = excluded.ts",
  ).run(String(step), Date.now());
  return true;
}
