/** Dump raw input-register blocks via the persistent client. Usage: npm run probe -- 0 40 80 120 160 */
import { existsSync } from 'node:fs';
import { LuxClient } from '../collector/lux/client.js';
import { DeviceFunction } from '../collector/lux/packet.js';

if (existsSync('.env')) process.loadEnvFile('.env');
const starts = process.argv.slice(2).map(Number);
const blocks = starts.length ? starts : [0, 40, 80, 120, 160];
const c = new LuxClient({
  host: process.env.LUX_HOST!, port: Number(process.env.LUX_PORT ?? 8000),
  datalog: process.env.LUX_DATALOG!, inverter: process.env.LUX_INVERTER_SERIAL || '0000000000',
});
c.on('unsolicited', (p) => console.log(`(unsolicited fn=0x${p.deviceFunction.toString(16)} reg=${p.register} n=${p.values.length / 2})`));
c.once('connected', async () => {
  for (const start of blocks) {
    try {
      const w = await c.read(DeviceFunction.ReadInput, start, 40);
      console.log(`\ninput ${start}..${start + 39}`);
      for (let i = 0; i < w.length; i += 10)
        console.log('  ' + w.slice(i, i + 10).map((v, j) => `${String(start + i + j).padStart(3)}:${String(v).padStart(5)}`).join(' '));
    } catch (e) { console.log(`input ${start}: ${(e as Error).message}`); }
  }
  c.stop();
});
c.start();
