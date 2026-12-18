/** Prints an APP_PASSWORD_HASH for the given password:  npm run -s hash-password  (prompts, input hidden) */
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { hashPassword } from '../src/lib/server/auth.ts';

let muted = false;
const out = new Writable({ write: (chunk, _enc, cb) => (muted || process.stderr.write(chunk), cb()) });
const rl = createInterface({ input: process.stdin, output: out, terminal: true });
process.stderr.write('Password: ');
muted = true;
rl.question('', (pw) => {
  rl.close();
  process.stderr.write('\n');
  if (pw.length < 10) {
    console.error('Use at least 10 characters.');
    process.exit(1);
  }
  console.log(hashPassword(pw));
});
