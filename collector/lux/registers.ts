/**
 * Input register decoding. Every field cites its source; see NOTES.md for the full table.
 *
 * E = eg4-bridge src/eg4/packet.rs `struct ReadInput1` (nom LittleEndian layout, registers 0..39)
 * H = luxpower-ha-integration custom_components/lxp_modbus/constants/input_registers.py
 * Both agree on every register in 0..39.
 */

/** Inverter state names — E: `StatusString::from_value`. */
export const STATUS_NAMES: Record<number, string> = {
  0x00: 'Standby',
  0x02: 'FW Updating',
  0x04: 'PV On-grid',
  0x08: 'PV Charge',
  0x0c: 'PV Charge On-grid',
  0x10: 'Battery On-grid',
  0x11: 'Bypass',
  0x14: 'PV & Battery On-grid',
  0x19: 'PV Charge + Bypass',
  0x20: 'AC Charge',
  0x28: 'PV & AC Charge',
  0x40: 'Battery Off-grid',
  0x80: 'PV Off-grid',
  0xc0: 'PV & Battery Off-grid',
  0x88: 'PV Charge Off-grid',
};

export type InputBlock0 = {
  status: number;
  status_text: string;
  v_pv_1: number | null; // V
  v_pv_2: number | null;
  v_pv_3: number | null;
  v_bat: number | null; // V
  soc: number; // %
  soh: number; // %
  internal_fault: number;
  p_pv_1: number; // W
  p_pv_2: number;
  p_pv_3: number;
  p_charge: number; // W into battery
  p_discharge: number; // W out of battery
  v_ac_r: number; // V grid
  v_ac_s: number;
  v_ac_t: number;
  f_ac: number; // Hz
  p_inv: number; // W inverter AC output
  p_rec: number; // W AC->DC rectifier (AC charging)
  i_inv_rms: number; // A
  pf: number; // 0..1
  v_eps_r: number;
  v_eps_s: number;
  v_eps_t: number;
  f_eps: number;
  p_eps: number; // W
  s_eps: number; // VA
  p_to_grid: number; // W export
  p_to_user: number; // W import
  e_pv_day_1: number; // kWh
  e_pv_day_2: number;
  e_pv_day_3: number;
  e_inv_day: number;
  e_rec_day: number;
  e_chg_day: number;
  e_dischg_day: number;
  e_eps_day: number;
  e_to_grid_day: number;
  e_to_user_day: number;
  v_bus_1: number; // V
  v_bus_2: number;
  // derived
  p_pv: number;
  p_battery: number; // + charging, - discharging (E: p_charge - p_discharge)
  p_grid: number; // + importing, - exporting (E: p_to_user - p_to_grid)
  e_pv_day: number;
  /** Derived AC-side balance; NOT a register. Input reg 170 (Pload, H) is authoritative — read in the collector. */
  p_load_derived: number;
};

const d10 = (v: number) => Math.round(v) / 10;
const d100 = (v: number) => Math.round(v) / 100;
/** E: Utils::le_u16_checked_div10 — 0 and 0xFFFF treated as "no reading". */
const checkedD10 = (v: number) => (v === 0 || v === 0xffff ? null : v / 10);
const round1 = (v: number) => Math.round(v * 10) / 10;

/** Decode input registers 0..39. `regs[i]` is register i. */
export function decodeInputBlock0(regs: number[]): InputBlock0 {
  if (regs.length < 40) throw new Error(`need 40 registers, got ${regs.length}`);
  const r = (i: number) => regs[i]!;
  const status = r(0);
  const b: Omit<InputBlock0, 'p_pv' | 'p_battery' | 'p_grid' | 'e_pv_day' | 'p_load_derived'> = {
    status,
    status_text: STATUS_NAMES[status] ?? `Unknown (0x${status.toString(16)})`,
    v_pv_1: checkedD10(r(1)),
    v_pv_2: checkedD10(r(2)),
    v_pv_3: checkedD10(r(3)),
    v_bat: checkedD10(r(4)),
    soc: r(5) & 0xff, // E: `soc: i8` then `soh: i8` -> low byte, high byte
    soh: r(5) >> 8,
    internal_fault: r(6),
    p_pv_1: r(7),
    p_pv_2: r(8),
    p_pv_3: r(9),
    p_charge: r(10),
    p_discharge: r(11),
    v_ac_r: d10(r(12)),
    v_ac_s: d10(r(13)),
    v_ac_t: d10(r(14)),
    f_ac: d100(r(15)),
    p_inv: r(16),
    p_rec: r(17),
    i_inv_rms: d100(r(18)), // E skips this (SkipBefore(2)); scaling from H (0.01 A)
    pf: r(19) / 1000,
    v_eps_r: d10(r(20)),
    v_eps_s: d10(r(21)),
    v_eps_t: d10(r(22)),
    f_eps: d100(r(23)),
    p_eps: r(24),
    s_eps: r(25),
    p_to_grid: r(26),
    p_to_user: r(27),
    e_pv_day_1: d10(r(28)),
    e_pv_day_2: d10(r(29)),
    e_pv_day_3: d10(r(30)),
    e_inv_day: d10(r(31)),
    e_rec_day: d10(r(32)),
    e_chg_day: d10(r(33)),
    e_dischg_day: d10(r(34)),
    e_eps_day: d10(r(35)),
    e_to_grid_day: d10(r(36)),
    e_to_user_day: d10(r(37)),
    v_bus_1: d10(r(38)),
    v_bus_2: d10(r(39)),
  };
  return {
    ...b,
    p_pv: b.p_pv_1 + b.p_pv_2 + b.p_pv_3,
    p_battery: b.p_charge - b.p_discharge,
    p_grid: b.p_to_user - b.p_to_grid,
    e_pv_day: round1(b.e_pv_day_1 + b.e_pv_day_2 + b.e_pv_day_3),
    // inverter AC out + grid import - grid export - AC charging
    p_load_derived: b.p_inv + b.p_to_user - b.p_to_grid - b.p_rec,
  };
}

const s16 = (v: number) => (v & 0x8000 ? v - 0x10000 : v);
/** 32-bit counter: low word first (H `*_L` / `*_H` pairs; E `le_u32` over the LE byte stream). */
const u32 = (regs: number[], i: number) => regs[i]! + regs[i + 1]! * 0x10000;

export type InputBlock40 = {
  e_pv_all_1: number; // kWh lifetime
  e_pv_all_2: number;
  e_pv_all_3: number;
  e_inv_all: number;
  e_rec_all: number;
  e_chg_all: number;
  e_dischg_all: number;
  e_eps_all: number;
  e_to_grid_all: number;
  e_to_user_all: number;
  fault_code: number; // bitmap
  warning_code: number; // bitmap
  t_inner: number; // °C
  t_rad_1: number;
  t_rad_2: number;
  t_bat: number;
  runtime_s: number;
};

/** Input registers 40..79. regs[0] is register 40. Sources: E `ReadInput2`, H 40..70. */
export function decodeInputBlock40(regs: number[]): InputBlock40 {
  if (regs.length < 40) throw new Error(`need 40 registers, got ${regs.length}`);
  const e = (i: number) => u32(regs, i) / 10;
  return {
    e_pv_all_1: e(0),
    e_pv_all_2: e(2),
    e_pv_all_3: e(4),
    e_inv_all: e(6),
    e_rec_all: e(8),
    e_chg_all: e(10),
    e_dischg_all: e(12),
    e_eps_all: e(14),
    e_to_grid_all: e(16),
    e_to_user_all: e(18),
    fault_code: u32(regs, 20),
    warning_code: u32(regs, 22),
    // E reads these as u16; decoded signed here so sub-zero outbuilding temps don't read as 65 5xx °C.
    t_inner: s16(regs[24]!),
    t_rad_1: s16(regs[25]!),
    t_rad_2: s16(regs[26]!),
    t_bat: s16(regs[27]!),
    runtime_s: u32(regs, 29),
  };
}

export type InputBlock80 = {
  bat_brand_type: number;
  bat_parallel_num: number;
  bat_capacity_ah: number;
  bat_current: number; // A, signed
  bms_fault: number;
  bms_warning: number;
  cell_v_max: number; // V
  cell_v_min: number;
  cell_t_max: number; // °C
  cell_t_min: number;
  bat_cycles: number;
  v_bat_inv: number; // V, inverter's own sample
  serial: string; // regs 115..119, ASCII LE pairs
};

/** Input registers 80..119. regs[0] is register 80. Sources: E `ReadInput3`, H 80..107, 115..119. */
export function decodeInputBlock80(regs: number[]): InputBlock80 {
  if (regs.length < 40) throw new Error(`need 40 registers, got ${regs.length}`);
  const r = (reg: number) => regs[reg - 80]!;
  let serial = '';
  for (let reg = 115; reg <= 119; reg++) serial += String.fromCharCode(r(reg) & 0xff, r(reg) >> 8);
  return {
    bat_brand_type: r(80),
    bat_parallel_num: r(96),
    bat_capacity_ah: r(97),
    bat_current: s16(r(98)) / 100, // H: signed, 0.01 A
    bms_fault: r(99),
    bms_warning: r(100),
    cell_v_max: r(101) / 1000,
    cell_v_min: r(102) / 1000,
    cell_t_max: s16(r(103)) / 10, // H: signed, 0.1 °C
    cell_t_min: s16(r(104)) / 10,
    bat_cycles: r(106),
    v_bat_inv: r(107) / 10,
    serial: serial.replace(/\0/g, ''),
  };
}
