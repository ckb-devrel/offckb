import { isDeepStrictEqual } from 'node:util';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as rpc } from '@ckb-ccc/core/advanced';
import { TYPE_ID_SCRIPT } from '../scripts/const';
import { callJsonRpc } from '../util/json-rpc';
import { computeMinCellCapacityShannons } from './capacity';

export const FEE_RATE = 1000;

export class UnavailableCell extends Error {
  constructor(readonly point: ccc.OutPoint) {
    super(`Input is not live: ${point.txHash}:${point.index}. Check the deployment history and node.`);
  }
}

export async function readLiveCell(url: string, point: ccc.OutPoint) {
  const response = await callJsonRpc(
    url,
    'get_live_cell',
    [rpc.outPointFrom(point), true],
    url.startsWith('https:') ? 15000 : 5000,
  );
  if (response?.status === 'dead' || response?.status === 'unknown') {
    throw new UnavailableCell(point);
  }
  if (response?.status !== 'live' || !response.cell?.output || typeof response.cell.data?.content !== 'string')
    throw new Error('Malformed live Cell response.');
  const { output, data } = response.cell;
  const cell = rpc.cellOutputTo(output);
  const encoded = rpc.cellOutputFrom(cell);
  const size = ccc.bytesFrom(data.content).length;
  if (
    !isDeepStrictEqual({ ...encoded, type: encoded.type ?? null }, { ...output, type: output.type ?? null }) ||
    cell.capacity < computeMinCellCapacityShannons(cell.lock, cell.type, BigInt(size))
  )
    throw new Error('Invalid live Cell output');
  // CKB uses the zero hash for an empty funding Cell's data.
  const dataHash = data.content === '0x' ? '0x' + '00'.repeat(32) : ccc.hashCkb(data.content);
  if (dataHash !== data.hash) throw new Error('Live Cell data hash mismatch');
  return { point, cell, dataHash, size };
}

export type LiveCell = Awaited<ReturnType<typeof readLiveCell>>;

interface ExpectedDeployment {
  rpcUrl: string;
  bytes: Buffer;
  typeId: boolean;
  lock: ccc.Script;
  dependency: ccc.CellDep;
  previous?: LiveCell;
}

type TransactionJson = ReturnType<typeof rpc.transactionFrom>;

function parseTransaction(info: unknown): ccc.Transaction {
  const file = info as {
    cell_tx?: TransactionJson;
    dep_group_tx?: unknown;
    cell_tx_signatures?: object;
    dep_group_tx_signatures?: object;
  };
  if (
    !file?.cell_tx ||
    file.dep_group_tx !== null ||
    !isDeepStrictEqual(file.cell_tx_signatures, {}) ||
    !isDeepStrictEqual(file.dep_group_tx_signatures, {})
  ) {
    throw new Error('Expected a single unsigned ckb-cli code Cell transaction');
  }
  try {
    const tx = rpc.transactionTo(file.cell_tx);
    // Do not let SDK defaults silently repair missing fields, capacities or
    // truncated output data. Rust emits null for an absent type script.
    const encoded = rpc.transactionFrom(tx);
    const outputs = encoded.outputs.map((o) => ({ ...o, type: o.type ?? null }));
    if (
      !isDeepStrictEqual({ ...encoded, outputs }, file.cell_tx) ||
      tx.version !== BigInt(0) ||
      tx.headerDeps.length ||
      !tx.inputs.length ||
      tx.inputs.length > 128 ||
      !tx.outputs.length ||
      tx.outputs.length > 2 ||
      tx.outputsData.length !== tx.outputs.length ||
      tx.cellDeps.length !== 1 ||
      tx.inputs.some((i) => i.since !== BigInt(0))
    )
      throw new Error();
    // v2.0.0 generates one standard sighash group with a 65-byte placeholder.
    const placeholder = ccc.hexFrom(ccc.WitnessArgs.from({ lock: '0x' + '00'.repeat(65) }).toBytes());
    if (
      tx.witnesses[0] !== placeholder ||
      tx.witnesses.length > tx.inputs.length ||
      tx.witnesses.slice(1).some((w) => w !== '0x')
    )
      throw new Error();
    tx.toBytes();
    return tx;
  } catch {
    throw new Error('Invalid ckb-cli transaction shape or unsigned witnesses');
  }
}

/** Report only independently decoded facts. Never use the tool's recipe to select inputs, output index or fees. */
export async function verifyPrepared(info: unknown, expected: ExpectedDeployment) {
  const { bytes, previous, lock, typeId, dependency, rpcUrl } = expected;
  const tx = parseTransaction(info);
  const [code, change] = tx.outputs;
  const minCapacity = computeMinCellCapacityShannons(lock, code.type, BigInt(bytes.length));
  if (
    !tx.cellDeps[0].eq(dependency) ||
    !code.lock.eq(lock) ||
    code.capacity !== minCapacity ||
    tx.outputsData[0] !== ccc.hexFrom(bytes)
  )
    throw new Error('Unexpected code, capacity, lock or dependency in deployment');
  if (
    change &&
    (!change.lock.eq(lock) ||
      change.type ||
      tx.outputsData[1] !== '0x' ||
      change.capacity < computeMinCellCapacityShannons(lock, undefined, BigInt(0)))
  )
    throw new Error('Unexpected change output in deployment');

  if (typeId) {
    const args = previous?.cell.type?.args ?? ccc.hashTypeId(tx.inputs[0], 0);
    if (!code.type?.eq({ ...TYPE_ID_SCRIPT.script, args })) throw new Error('Unexpected Type ID in deployment');
  } else if (code.type || previous) throw new Error('Unexpected type script in plain deployment');

  let total = BigInt(0);
  const inputs = [];
  const seen = new Set<string>();
  for (const [index, input] of tx.inputs.entries()) {
    const point = input.previousOutput;
    const id = `${point.txHash}:${point.index}`;
    if (seen.has(id)) throw new Error('Duplicate deployment input');
    seen.add(id);
    const live = await readLiveCell(rpcUrl, point);
    if (!live.cell.lock.eq(lock)) throw new Error('Unexpected input owner');
    if (index === 0 && previous) {
      if (!point.eq(previous.point) || !live.cell.eq(previous.cell) || live.dataHash !== previous.dataHash)
        throw new Error('Upgrade must consume the verified code Cell');
    } else if (live.cell.type || live.size !== 0) throw new Error('Expected plain CKB funding inputs');
    total += live.cell.capacity;
    inputs.push({ outPoint: rpc.outPointFrom(point), capacity: live.cell.capacity.toString() });
  }
  const fee = total - code.capacity - (change?.capacity ?? BigInt(0));
  if (fee !== tx.estimateFee(FEE_RATE)) throw new Error(`Unexpected deployment fee: ${fee} shannons`);
  return {
    txHash: tx.hash(),
    typeId: code.type?.hash() ?? null,
    inputs,
    minimumCapacity: minCapacity.toString(),
    outputCapacity: code.capacity.toString(),
    changeCapacity: (change?.capacity ?? BigInt(0)).toString(),
    fee: fee.toString(),
    feeRate: FEE_RATE,
    transaction: rpc.transactionFrom(tx),
  };
}
