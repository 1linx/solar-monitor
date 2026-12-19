/**
 * Generate the key pair the website signs push notifications with (VAPID).
 * Paste both lines into the server's .env and restart. Run it once: changing the keys
 * later means every phone has to turn notifications on again.
 */
import { generateVAPIDKeys } from 'web-push';

const k = generateVAPIDKeys();
console.log(`VAPID_PUBLIC_KEY=${k.publicKey}`);
console.log(`VAPID_PRIVATE_KEY=${k.privateKey}`);
