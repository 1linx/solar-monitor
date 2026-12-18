import { describe, expect, it } from 'vitest';
import { decodeInputBlock40, decodeInputBlock80 } from '../collector/lux/registers.js';

// Raw words captured from the real Lux 3600 on 2026-12-18 ~17:49 via `npm run probe`.
const LIVE_40 = [
  28877, 0, 4037, 2, 0, 0, 15675, 2, 1741, 0, 46251, 0, 43337, 0, 0, 0, 48456, 0, 15918, 2,
  0, 0, 0, 0, 26, 15, 16, 0, 0, 62989, 1588, 0, 0, 0, 0, 0, 0, 0, 0, 0,
];
const LIVE_80 = [
  1050, 800, 1000, 576, 0, 2, 0, 0, 0, 0, 192, 0, 0, 0, 0, 3, 2, 126, 0, 0,
  0, 3280, 3008, 110, 100, 0, 606, 514, 0, 0, 0, 0, 0, 0, 0, 12849, 13363, 13877, 14391, 12345, // regs 115-119 replaced with a dummy serial "1234567890"
];

describe('decodeInputBlock40', () => {
  it('decodes live lifetime counters, codes and temps', () => {
    const d = decodeInputBlock40(LIVE_40);
    expect(d.e_pv_all_1).toBe(2887.7);
    expect(d.e_pv_all_2).toBe(13510.9); // 4037 + 2*65536 = 135109
    expect(d.e_inv_all).toBe(14674.7);
    expect(d.e_chg_all).toBe(4625.1);
    expect(d.e_to_user_all).toBe(14699);
    expect(d.fault_code).toBe(0);
    expect(d.warning_code).toBe(0);
    expect(d.t_inner).toBe(26);
    expect(d.t_rad_1).toBe(15);
    expect(d.runtime_s).toBe(62989 + 1588 * 65536);
  });

  it('decodes sub-zero temperatures as negative', () => {
    const w = LIVE_40.slice();
    w[25] = 0xfffd;
    expect(decodeInputBlock40(w).t_rad_1).toBe(-3);
  });
});

describe('decodeInputBlock80', () => {
  it('decodes live BMS data and the serial', () => {
    const d = decodeInputBlock80(LIVE_80);
    expect(d.bat_parallel_num).toBe(2);
    expect(d.bat_capacity_ah).toBe(126);
    expect(d.cell_v_max).toBe(3.28);
    expect(d.cell_v_min).toBe(3.008);
    expect(d.cell_t_max).toBe(11);
    expect(d.cell_t_min).toBe(10);
    expect(d.bat_cycles).toBe(606);
    expect(d.v_bat_inv).toBe(51.4);
    expect(d.serial).toBe('1234567890');
  });
});
