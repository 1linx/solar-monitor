/**
 * Register an authenticator app.
 *
 *   npm run -s totp-setup
 *
 * Prints a QR code to scan, then asks for a code from the app to prove it worked.
 * Only then does it print the TOTP_SECRET line for .env. Best run on the server itself
 * (over SSH), so the secret never leaves it. Re-running makes a new secret; putting that in .env
 * replaces the old one and signs out every device.
 */
import QRCode from 'qrcode';
import { createInterface } from 'node:readline';
import { generateSecret, otpauthUri, verifyTotp } from '../src/lib/server/totp.ts';

const secret = generateSecret();
const uri = otpauthUri(secret);

console.log('\nScan this with your authenticator app (it will appear as "Solar Monitor"):\n');
console.log(await QRCode.toString(uri, { type: 'terminal', small: true, errorCorrectionLevel: 'M' }));
console.log(`Can't scan? Add it manually: key ${secret.replace(/(.{4})/g, '$1 ').trim()} (time-based, 6 digits)\n`);

const rl = createInterface({ input: process.stdin });
const lines = rl[Symbol.asyncIterator]();
for (let attempt = 1; attempt <= 3; attempt++) {
  process.stderr.write('Enter the 6-digit code the app now shows: ');
  const next = await lines.next();
  if (next.done) break;
  if (verifyTotp(secret, String(next.value)) !== null) {
    rl.close();
    console.log('\n✓ Code accepted. Put this line in the website .env, then restart (pm2 restart solar-monitor --update-env):\n');
    console.log(`TOTP_SECRET=${secret}\n`);
    process.exit(0);
  }
  console.error(attempt < 3 ? '✗ That code did not match. Check the phone clock is automatic, and try the next code.' : '✗ Still no match.');
}
rl.close();
console.error('\nNothing was saved. Delete the "Solar Monitor" entry from the app and run this again.');
process.exit(1);
