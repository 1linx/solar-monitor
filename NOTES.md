# Protocol & register notes

Every register decoded by this project, its scaling, and where it came from. Nothing here was written
from memory. Each line was checked against the cloned source at the commit shown.

## Sources

| Key | Repo | Commit | Files used |
|-----|------|--------|------------|
| **E** | `jaredmauch/eg4-bridge` | `0674498f` (2026-12-13) | `src/eg4/packet.rs` (`ReadInput1`, `TranslatedData::decode/bytes`, `has_value_length_byte`, `Heartbeat`, `StatusString`), `src/eg4/packet_decoder.rs`, `src/utils.rs`, `tests/test_packet_tcp_frames/golden.rs`, `tests/test_crc16_modbus.rs` |
| **C** | `celsworth/lxp-bridge` (+ wiki) | default branch | `src/lxp/packet.rs` `TcpFrameFactory::build`, `src/lxp/inverter.rs` `handle_incoming_packet`; wiki `TCP-Packet-Spec.md`, `Inverter-Basics.md#heartbeats`, `Configuration.md` |
| **H** | `ant0nkr/luxpower-ha-integration` | `0c48889c` (2026-12-11) | `custom_components/lxp_modbus/constants/input_registers.py`, `classes/lxp_request_builder.py`, `classes/lxp_packet_utils.py` |

## Framing (`collector/lux/packet.ts`)

| Offset | Size | Field | Source |
|---|---|---|---|
| 0 | 2 | `A1 1A` prefix | C, E, H |
| 2 | 2 | protocol, LE. Requests use 1 (2 for write-multi). Replies are seen as 2 or 5 | E `TranslatedData::protocol`, H `PROTOCOL = 1` |
| 4 | 2 | length of the rest of the frame, LE (frame = 6 + n) | C wiki, E decoder |
| 6 | 1 | always `01` | C |
| 7 | 1 | TCP function: `C1` heartbeat, `C2` translated data, `C3` read param, `C4` write param | E `TcpFunction`, C wiki |
| 8 | 10 | datalog serial (ASCII) | all |
| 18 | 2 | inner data length, LE, excluding the CRC (TranslatedData only) | E `bytes()`, H `DATA_LENGTH = 18` |
| 20 | 1 | address: `0` to the inverter, `1` from it | E, C wiki |
| 21 | 1 | device function `03`/`04`/`06`/`10`, errors `83`/`84`/`86`/`90` | E `DeviceFunction` |
| 22 | 10 | inverter serial (ASCII) | all |
| 32 | 2 | start register, LE | all |
| 34 | … | request: count (u16 LE). Reply: `[len byte if protocol ≠ 1 and fn is 03/04]` + values (u16 LE each) | E `has_value_length_byte` |
| end-2 | 2 | CRC-16/MODBUS over `[20 .. end-2]`, LE | E decoder, H `compute_crc` |

**Discrepancy found.** The current eg4-bridge `TcpFrameFactory::create_frame` (packet.rs ~L1449)
writes `datalog + type byte + BE length + data` with no `A1 1A` header. That matches neither its
own decoder, celsworth's original, nor H. We follow C/H for the send side.

**Heartbeats.** The dongle sends a heartbeat about once a minute. Per C's wiki, a client only needs
to echo it back if the dongle is *not* talking to LuxCloud; otherwise LuxCloud already answers. We
echo only when `LUX_REPLY_HEARTBEATS=true` (default false, as in C).

**Unsolicited frames.** While LuxCloud is connected, the dongle also forwards the cloud's own
read replies to every local client. Match replies on (function, start register), not on order.

## Input registers 0–39 (`collector/lux/registers.ts`)

E (`ReadInput1`) and H (`input_registers.py`) agree on every row.

| Reg | Field | Raw → value | Unit | Notes |
|---|---|---|---|---|
| 0 | `status` | as-is | enum | names from E `StatusString` |
| 1 | `v_pv_1` | ÷10 | V | 0 or 0xFFFF → null (E `le_u16_checked_div10`) |
| 2 | `v_pv_2` | ÷10 | V | same |
| 3 | `v_pv_3` | ÷10 | V | same; unused on a Lux 3600 |
| 4 | `v_bat` | ÷10 | V | same |
| 5 | `soc` / `soh` | low byte / high byte | % | E reads two `i8`s; H `I_SOC_SOH` |
| 6 | `internal_fault` | as-is | code | |
| 7 | `p_pv_1` | as-is | W | |
| 8 | `p_pv_2` | as-is | W | |
| 9 | `p_pv_3` | as-is | W | |
| 10 | `p_charge` | as-is | W | power into the battery |
| 11 | `p_discharge` | as-is | W | power out of the battery |
| 12 | `v_ac_r` | ÷10 | V | grid voltage |
| 13–14 | `v_ac_s`, `v_ac_t` | ÷10 | V | 3-phase only, ignore |
| 15 | `f_ac` | ÷100 | Hz | |
| 16 | `p_inv` | as-is | W | inverter AC output |
| 17 | `p_rec` | as-is | W | AC→DC rectifier (AC charging) |
| 18 | `i_inv_rms` | ÷100 | A | E skips it; scaling from H |
| 19 | `pf` | ÷1000 | — | |
| 20 | `v_eps_r` | ÷10 | V | |
| 21–22 | `v_eps_s`, `v_eps_t` | ÷10 | V | 3-phase only, ignore |
| 23 | `f_eps` | ÷100 | Hz | |
| 24 | `p_eps` | as-is | W | |
| 25 | `s_eps` | as-is | VA | |
| 26 | `p_to_grid` | as-is | W | export |
| 27 | `p_to_user` | as-is | W | import |
| 28–30 | `e_pv_day_1..3` | ÷10 | kWh | |
| 31 | `e_inv_day` | ÷10 | kWh | |
| 32 | `e_rec_day` | ÷10 | kWh | |
| 33 | `e_chg_day` | ÷10 | kWh | |
| 34 | `e_dischg_day` | ÷10 | kWh | |
| 35 | `e_eps_day` | ÷10 | kWh | |
| 36 | `e_to_grid_day` | ÷10 | kWh | |
| 37 | `e_to_user_day` | ÷10 | kWh | |
| 38 | `v_bus_1` | ÷10 | V | |
| 39 | `v_bus_2` | ÷10 | V | |

Derived values (computed by us, not registers):
- `p_pv = p_pv_1 + p_pv_2 + p_pv_3` (E)
- `p_battery = p_charge − p_discharge` (E)
- `p_grid = p_to_user − p_to_grid` (E, H "Grid Flow")
- `p_load_derived = p_inv + p_to_user − p_to_grid − p_rec`. This is our own AC-side balance.
  H documents **reg 170 `I_PLOAD`** (W, load in on-grid mode), which the collector will read from
  the 160–199 block and treat as the authoritative value.

Validated against E's golden `READ_INPUTS_REPLY` frame: it decodes to a coherent overnight
AC-charge snapshot (3,876 W import, 3,526 W rectifier, 3,456 W into the battery, about 350 W load).

## Input registers 40–79 (`decodeInputBlock40`)

Sources: E `ReadInput2`, H constants 40–70. 32-bit values are low word first (H `*_L`/`*_H`).

| Reg | Field | Raw → value | Unit | Notes |
|---|---|---|---|---|
| 40–41 | `e_pv_all_1` | u32 ÷10 | kWh | lifetime |
| 42–43 | `e_pv_all_2` | u32 ÷10 | kWh | |
| 44–45 | `e_pv_all_3` | u32 ÷10 | kWh | unused on a Lux 3600 |
| 46–47 | `e_inv_all` | u32 ÷10 | kWh | |
| 48–49 | `e_rec_all` | u32 ÷10 | kWh | |
| 50–51 | `e_chg_all` | u32 ÷10 | kWh | |
| 52–53 | `e_dischg_all` | u32 ÷10 | kWh | |
| 54–55 | `e_eps_all` | u32 ÷10 | kWh | |
| 56–57 | `e_to_grid_all` | u32 ÷10 | kWh | export |
| 58–59 | `e_to_user_all` | u32 ÷10 | kWh | import |
| 60–61 | `fault_code` | u32 bitmap | | |
| 62–63 | `warning_code` | u32 bitmap | | |
| 64 | `t_inner` | **signed** | °C | E reads u16; we decode signed for sub-zero |
| 65 | `t_rad_1` | signed | °C | |
| 66 | `t_rad_2` | signed | °C | |
| 67 | `t_bat` | signed | °C | reads 0 on this system: use BMS cell temps |
| 69–70 | `runtime_s` | u32 | s | |

## Input registers 80–119 (`decodeInputBlock80`)

Sources: E `ReadInput3`, H constants 80–107, 115–119.

| Reg | Field | Raw → value | Unit | Notes |
|---|---|---|---|---|
| 80 | `bat_brand_type` | as-is | code | |
| 96 | `bat_parallel_num` | as-is | | reads 2 ✓ |
| 97 | `bat_capacity_ah` | as-is | Ah | reads 126 ✓ (2 × 63 Ah) |
| 98 | `bat_current` | signed ÷100 | A | H |
| 99 | `bms_fault` | as-is | code | |
| 100 | `bms_warning` | as-is | code | |
| 101 | `cell_v_max` | ÷1000 | V | |
| 102 | `cell_v_min` | ÷1000 | V | |
| 103 | `cell_t_max` | signed ÷10 | °C | H |
| 104 | `cell_t_min` | signed ÷10 | °C | H |
| 106 | `bat_cycles` | as-is | | |
| 107 | `v_bat_inv` | ÷10 | V | |
| 115–119 | `serial` | ASCII, low byte first | | decodes to the serial on the inverter label ✓ |

**Not decoded on purpose.** Regs 81–82 (BMS max charge/discharge current): E uses ÷10 in one struct
and ÷100 in another, and H says 0.01 A. The live value 800 would mean 8 A or 80 A. Left out until
we can check it against the battery spec.

## Holding registers used for grid-charge control (`collector/control.ts`)

Sources: **H** = luxpower-ha-integration `constants/hold_registers.py`, `entity_descriptions/time_types.py`,
`classes/lxp_request_builder.py`; **W** = lxp-bridge wiki `Holdings.md`, `Inverter-Setup.md`,
`Troubleshooting.md`; **L** = lxp-bridge `src/coordinator/commands/timesync.rs`, `time_register_ops.rs`.

| Reg | Meaning | Encoding | Read | Written | Source |
|---|---|---|---|---|---|
| 12 | clock year, month | low byte = year − 2000, high byte = month | ✓ | | H, L |
| 13 | clock day, hour | low = day, high = hour | ✓ | | H, L |
| 14 | clock minute, second | low = minute, high = second | ✓ | | H, L |
| 21 | function enable bits | **bit 7 = ACChargeEn**; bit 11 ForcedChgEn, bit 15 FeedInGridEn, … | ✓ | bit 7 only | H, W |
| 66 | AC charge power | % (0–100) | ✓ | | H, W |
| 67 | AC charge SOC limit | % (0–100) | ✓ | ✓ | H, W |
| 68/69 | AC charge window 1 start/end | `hour \| minute << 8`; start = end means unused | ✓ | ✓ | H, W, L |
| 70/71 | AC charge window 2 | same | ✓ | ✓ | H, W, L |
| 72/73 | AC charge window 3 | same | ✓ | ✓ | H, W, L |
| 120 | bits 1–3 AC charge type (0 off, 1 time, 2 volt, 3 SOC) | newer firmware only | ✓ (display) | | H, W |

**Write frame** (function 0x06): identical to a read request with the register count replaced by the
value (H `prepare_packet_for_write`); the reply echoes register and value with no length byte. Our
encoder matches H byte for byte (`tests/packet.test.ts`).

**How a charge works.** Start: pick a free window (3, then 2, then 1), write it from the inverter's
current clock to start + duration (never past 23:59), set reg 67 to the target, set bit 7 of reg 21
(read-modify-write, refusing any other bit change). Every write is echo-checked and read back. Stop:
zero our window (W `Troubleshooting.md`: leftover windows can keep drawing grid power), restore reg 67
if it still holds our target, and clear bit 7 only if it was clear before. The collector also stops
the charge when the battery reaches the target or the window ends. The window is a daily schedule on
the inverter, so if the collector were down at the end time it would recur the next day until the
collector cleans it up.

**Scheduled charges** use the same mechanism. Each owned window (manual or scheduled) has its own slot;
the SOC limit is the highest target among them, and bit 7 and the limit are restored only when the
last one ends. Scheduled windows are written 5 minutes before the charge starts and converted to the
inverter's clock using the measured skew. They are not ended at the target: the battery stays full
until the window ends.

Not yet confirmed on this inverter: the behaviour above is from the references and tested against a
simulator. Check the first real charge in LuxCloud as well.

## What this inverter does not support (probed 2026-12-18)

Input regs 120–199 read all zeros except 174 (=6), including **reg 170 `Pload`** (H) while the house
drew 2.7 kW. Load power and energy are therefore derived:
- `p_load = p_inv + p_import − p_export − p_rec`
- load today `= e_inv_day + e_import_day − e_export_day − e_rec_day`

Reg 6 (`internal_fault`) reads 1285 (0x0505) while regs 60–63 (fault/warning) read 0, so reg 6 is
not treated as a fault indicator.

## PV1/PV2 mapping evidence

Lifetime totals: PV1 2,888 kWh, PV2 13,511 kWh. The 12-panel Array A should produce about 3× Array B
before orientation effects, so PV2 is very likely Array A. Confirm with a sunny midday reading, then
set `PV1_ARRAY=B`, `PV2_ARRAY=A`.
