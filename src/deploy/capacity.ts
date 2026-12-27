import { ccc } from '@ckb-ccc/core';

export const SHANNONS_PER_CKB = BigInt('100000000');
/** Bytes occupied by a Cell's capacity field (8) plus a Script's code_hash (32) and hash_type (1). */
const CELL_CAPACITY_FIELD_BYTES = BigInt(8);
const SCRIPT_OVERHEAD_BYTES = BigInt(33);

/**
 * Data-only occupied capacity in shannons (1 byte = 1 CKB).
 * This legacy metric excludes cell output structure, lock script and type script overhead.
 */
export function computeDataOccupiedCapacityShannons(dataByteLength: bigint): bigint {
  return dataByteLength * SHANNONS_PER_CKB;
}

/**
 * Full minimum occupied capacity (in shannons) of a Cell, including its capacity
 * field (8 bytes), lock script, optional type script (e.g. Type ID = 65 bytes)
 * and data. A secp256k1 lock (20-byte args) is 61 CKB; adding Type ID brings the
 * structural overhead to 126 CKB before contract data bytes.
 */
export function computeMinCellCapacityShannons(
  lockScript: { args: string },
  typeScript: { args: string } | undefined | null,
  dataByteLength: bigint,
): bigint {
  const lockBytes = SCRIPT_OVERHEAD_BYTES + BigInt(ccc.bytesFrom(lockScript.args).byteLength);
  const typeBytes = typeScript ? SCRIPT_OVERHEAD_BYTES + BigInt(ccc.bytesFrom(typeScript.args).byteLength) : BigInt(0);
  return (CELL_CAPACITY_FIELD_BYTES + lockBytes + typeBytes + dataByteLength) * SHANNONS_PER_CKB;
}

export function formatShannonsInCkb(shannons: bigint): string {
  const whole = shannons / SHANNONS_PER_CKB;
  const frac = shannons % SHANNONS_PER_CKB;
  const fracStr = frac.toString().padStart(8, '0').replace(/0+$/, '');
  return (fracStr ? `${whole}.${fracStr}` : whole.toString()) + ' CKB';
}
