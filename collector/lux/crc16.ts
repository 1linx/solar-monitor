/**
 * CRC-16/MODBUS (poly 0xA001 reflected, init 0xFFFF).
 *
 * Ported from luxpower-ha-integration custom_components/lxp_modbus/classes/lxp_packet_utils.py
 * (compute_crc). eg4-bridge uses crc16::State::<crc16::MODBUS> for the same thing
 * (src/eg4/packet.rs TranslatedData::checksum). On the wire the result is little-endian.
 */
export function crc16Modbus(data: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of data) {
    crc ^= byte;
    for (let i = 0; i < 8; i++) {
      crc = crc & 1 ? (crc >>> 1) ^ 0xa001 : crc >>> 1;
    }
  }
  return crc & 0xffff;
}
