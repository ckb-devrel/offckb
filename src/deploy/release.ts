import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as rpc } from '@ckb-ccc/core/advanced';
import { Network } from '../type/base';
import { TYPE_ID_SCRIPT } from '../scripts/const';
import { callJsonRpc } from '../util/json-rpc';
import { logger } from '../util/logger';
import { computeDataOccupiedCapacityShannons, computeMinCellCapacityShannons } from './capacity';
import { DeployChain } from './chain';
import { safeName } from './identity';
import { Plan, Receipt, readReceipt, findReceipt } from './prepare';
import { Signature, checkSubmission, assertApproved } from './sign';
import { readLiveCell, UnavailableCell } from './verify-prepared';
import { Workspace, RecordEntry, Version, latest, nextMigration } from './workspace';

export const CONFIRMATIONS = { devnet: 1, testnet: 2, mainnet: 24 };

async function confirmed(chain: DeployChain, hash: string) {
  const response = await callJsonRpc(chain.rpcUrl, 'get_transaction', [hash]);
  const status = response?.tx_status;
  if (status?.status !== 'committed' || !status.block_hash) return null;
  const tx = rpc.transactionTo(response.transaction);
  if (tx.hash() !== hash) throw new Error('RPC returned a different transaction.');
  const height = status.block_number ?? (await callJsonRpc(chain.rpcUrl, 'get_header', [status.block_hash]))?.number;
  if (!/^0x[a-f0-9]+$/.test(height)) throw new Error('Cannot determine confirmation height.');
  const [canonical, tip] = await Promise.all([
    callJsonRpc(chain.rpcUrl, 'get_block_hash', [height]),
    callJsonRpc(chain.rpcUrl, 'get_tip_block_number', []),
  ]);
  if (
    canonical !== status.block_hash ||
    BigInt(tip) - BigInt(height) + BigInt(1) < BigInt(CONFIRMATIONS[chain.network])
  )
    return null;
  return { blockHash: String(status.block_hash), height: String(height), tx };
}

export async function checkedVersion(
  chain: DeployChain,
  name: string,
  hash: string,
  index: number,
  file: string,
): Promise<Version | null> {
  const verified = await confirmed(chain, hash);
  if (!verified) return null;
  const { tx, blockHash, height } = verified;
  const output = tx.outputs[index];
  if (!output) throw new Error('Unknown deployment output index');
  const { lock, type } = output;
  const live = await readLiveCell(chain.rpcUrl, ccc.OutPoint.from({ txHash: hash, index }));
  if (!live.cell.eq(output) || !live.size || live.dataHash !== ccc.hashCkb(tx.outputsData[index]))
    throw new Error('Code Cell does not match the confirmed transaction.');
  if (type && (type.args.length !== 66 || !type.eq({ ...TYPE_ID_SCRIPT.script, args: type.args })))
    throw new Error('Only plain and Type ID code Cells can be imported.');
  const size = BigInt(live.size);
  return {
    blockHash,
    height,
    file,
    migration: '',
    lock: rpc.scriptFrom(lock),
    receipt: {
      name: safeName(name),
      tx_hash: hash,
      index,
      type_id: type?.hash(),
      data_hash: live.dataHash,
      occupied_capacity: Number(computeDataOccupiedCapacityShannons(size)),
      min_cell_capacity: computeMinCellCapacityShannons(lock, type, size).toString(),
      cell_capacity: output.capacity.toString(),
    },
  };
}

function sameReceipt(a: Receipt, b: Receipt) {
  return (
    a.tx_hash === b.tx_hash &&
    a.index === b.index &&
    a.data_hash === b.data_hash &&
    (a.type_id ?? null) === (b.type_id ?? null)
  );
}

function migrationFile(ws: Workspace, entry: RecordEntry, v: Version) {
  const dir = path.join(ws.root, entry.network, entry.exportKey, 'migrations');
  if (fs.existsSync(dir)) {
    const tail = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .pop();
    if (tail && sameReceipt(readReceipt(path.join(dir, tail)), v.receipt)) return tail;
  }
  return nextMigration(dir);
}

function promote(ws: Workspace, c: RecordEntry, version: Version) {
  version.migration = migrationFile(ws, c, version);
  ws.writeVersion(c, version);
  c.file = version.file;
  c.versions.push(version);
  delete c.pending;
  delete c.unavailable;
  ws.save();
}

export async function refreshEntry(ws: Workspace, chain: DeployChain, entry: RecordEntry) {
  if (entry.genesisHash !== chain.genesisHash || entry.instanceHash !== chain.instanceHash) {
    entry.unavailable = 'chain_changed';
    return;
  }
  const plan = entry.pending?.plan;
  const active = latest(entry);
  const hash = plan?.txHash ?? active?.receipt.tx_hash;
  if (!hash) return;
  try {
    const v = await checkedVersion(
      chain,
      entry.exportKey,
      hash,
      plan ? 0 : active!.receipt.index,
      plan?.artifact.file ?? entry.file,
    );
    if (!v) {
      entry.unavailable = plan ? 'replacement_unconfirmed' : 'reorg_rollback';
      return;
    }
    if (plan) {
      assertApproved(plan, plan.approvalDigest);
      if (
        plan.contractId !== entry.id ||
        plan.name !== entry.exportKey ||
        plan.instanceHash !== entry.instanceHash ||
        plan.artifact.dataHash !== v.receipt.data_hash ||
        (v.receipt.type_id ?? null) !== plan.typeId ||
        !rpc.scriptTo(v.lock).eq(rpc.scriptTo(plan.controlLock)) ||
        v.receipt.cell_capacity !== plan.outputCapacity
      )
        throw new Error('Confirmed deployment differs from the intended code, Type ID, capacity or lock.');
      v.approvalDigest = plan.approvalDigest;
      promote(ws, entry, v);
    } else if (active) {
      if (!sameReceipt(active.receipt, v.receipt) || !rpc.scriptTo(active.lock).eq(rpc.scriptTo(v.lock)))
        throw new Error('Confirmed deployment differs from local records.');
      active.height = v.height;
      active.blockHash = v.blockHash;
      delete entry.unavailable;
    }
  } catch (e) {
    if (!(e instanceof UnavailableCell)) throw e;
    entry.unavailable = 'cell_spent';
  }
}

export async function reconcile(ws: Workspace, chain: DeployChain) {
  if (ws.splitExport) logger.warn('split_export: repairing deployment exports from the journal and live Cells.');
  const entries = ws.entries(chain.network);
  for (const entry of entries) await refreshEntry(ws, chain, entry);
  // Preserve unmigrated deployments on partial imports. Recheck legacy entries
  // before keeping them in the active network's compatibility projection.
  const scripts = ws.scripts[chain.network];
  for (const [name, script] of Object.entries(scripts)) {
    if (entries.some((c) => c.exportKey === name)) continue;
    const dep = script?.cellDeps?.[0]?.cellDep;
    if (!script || !dep || dep.depType !== 'code' || script.cellDeps.length !== 1) continue;
    try {
      const live = await readLiveCell(chain.rpcUrl, ccc.OutPoint.from(dep.outPoint));
      if (
        (script.hashType === 'type' ? live.cell.type?.hash() : live.dataHash) !== script.codeHash ||
        (script.dataHash && script.dataHash !== live.dataHash)
      )
        delete scripts[name];
    } catch (e) {
      if (!(e instanceof UnavailableCell)) throw e;
      delete scripts[name];
    }
  }
  ws.save();
  return entries.map((c) => ws.summary(c));
}

function newEntry(chain: DeployChain, id: string, key: string, file: string, managed: boolean): RecordEntry {
  return {
    id: safeName(id),
    exportKey: safeName(key),
    network: chain.network,
    instanceHash: chain.instanceHash,
    genesisHash: chain.genesisHash,
    file,
    managed,
    versions: [],
  };
}

export async function importVersion(
  ws: Workspace,
  chain: DeployChain,
  id: string,
  receipt: Receipt | undefined,
  point: { txHash: string; index: number },
  file: string,
  key = receipt?.name ?? id,
  managed = true,
) {
  let entry = ws.lookup(chain.network, id, key);
  if (entry?.pending) throw new Error('Resolve the pending transaction before importing.');
  const version = await checkedVersion(chain, key, point.txHash, point.index, file);
  if (!version || (receipt && !sameReceipt(receipt, version.receipt)))
    throw new Error('Migration does not match a confirmed live Cell.');
  if (entry) {
    if (entry.instanceHash !== chain.instanceHash || !sameReceipt(latest(entry)!.receipt, version.receipt))
      throw new Error('Different deployment already registered.');
    if (managed) entry.managed = true;
    if (file) entry.file = file;
  } else {
    const legacy = ws.scripts[chain.network][key]?.cellDeps?.[0]?.cellDep.outPoint;
    if (legacy && (legacy.txHash !== point.txHash || Number(legacy.index) !== point.index))
      throw new Error('Export key is already in use.');
    for (const [name, script] of Object.entries(ws.scripts[chain.network])) {
      const other = script?.cellDeps?.[0]?.cellDep?.outPoint;
      if (name !== key && other?.txHash === point.txHash && Number(other.index) === point.index)
        throw new Error('Cell already has an export key. Import its original migration.');
    }
    const existing = findReceipt('inspect', key, { network: chain.network, output: ws.root });
    if (existing && !sameReceipt(existing, version.receipt))
      throw new Error('A different migration already owns this export key.');
    for (const other of ws.entries(chain.network)) {
      const r = latest(other)?.receipt;
      if (r && (sameReceipt(r, version.receipt) || (r.type_id && r.type_id === version.receipt.type_id)))
        throw new Error('Cell is already tracked by another contract.');
    }
    entry = newEntry(chain, id, key, file, managed);
    ws.journal.contracts.push(entry);
    promote(ws, entry, version);
  }
  ws.save();
  return entry;
}

export function assertCurrent(entry: RecordEntry | undefined, chain: DeployChain) {
  if (!entry) return;
  if (entry.pending) throw new Error('Deployment pending. Check contract status before deploying again.');
  if (entry.unavailable || entry.instanceHash !== chain.instanceHash || entry.genesisHash !== chain.genesisHash)
    throw new Error('Deployment unavailable on this chain. Run contract status and check the output directory.');
}

export async function publish(
  ws: Workspace,
  chain: DeployChain,
  plan: Plan,
  signature: Signature,
  managed: boolean,
  retry = false,
) {
  let entry = ws.lookup(chain.network, plan.contractId, plan.name);
  if (retry) {
    if (
      !entry?.pending ||
      entry.pending.plan.approvalDigest !== plan.approvalDigest ||
      entry.pending.signature.signature !== signature.signature
    )
      throw new Error('Only the exact pending transaction can be retried.');
    await refreshEntry(ws, chain, entry);
    if (!entry.pending) return ws.summary(entry);
    const known = await callJsonRpc(chain.rpcUrl, 'get_transaction', [plan.txHash]);
    if (['committed', 'pending', 'proposed'].includes(known?.tx_status?.status)) return ws.summary(entry);
  } else {
    assertCurrent(entry, chain);
    if (entry?.managed && !managed) throw new Error('Use contract upgrade for a managed contract.');
    const current = entry && latest(entry)?.receipt;
    if (plan.previous) {
      if (
        !current ||
        current.tx_hash !== plan.previous.outPoint.tx_hash ||
        current.index !== Number(plan.previous.outPoint.index) ||
        current.type_id !== plan.typeId ||
        current.data_hash !== plan.previous.dataHash
      )
        throw new Error('Upgrade requires the current deployment. Import the live migration first.');
    } else if (current && (current.type_id || plan.typeId))
      throw new Error('Cannot replace an existing deployment with a new Type ID.');
    if (
      !entry &&
      (ws.scripts[chain.network][plan.name] ||
        findReceipt('inspect', plan.name, { network: chain.network, output: ws.root }))
    )
      throw new Error('Import the existing deployment first.');
    for (const other of ws.entries(chain.network)) {
      if (
        other.pending?.plan.inputs.some((a) =>
          plan.inputs.some((b) => a.outPoint.tx_hash === b.outPoint.tx_hash && a.outPoint.index === b.outPoint.index),
        )
      )
        throw new Error('An input is reserved by another pending deployment.');
    }
  }
  const tx = await checkSubmission(chain, plan, signature);
  if (!entry) {
    entry = newEntry(chain, plan.contractId, plan.name, plan.artifact.file, managed);
    ws.journal.contracts.push(entry);
  }
  if (managed) entry.managed = true;
  entry.pending = { plan, signature, attempts: (entry.pending?.attempts ?? 0) + 1 };
  ws.save();
  logger.info('Submitting ' + plan.name + ' ' + plan.txHash);
  try {
    const returned = await callJsonRpc(chain.rpcUrl, 'send_transaction', [tx]);
    if (returned !== plan.txHash) throw new Error('Unexpected transaction hash returned by node.');
    // Mainnet finality typically outlasts an interactive command. The durable
    // intent is enough for status to resume without another signature or send.
    if (chain.network === Network.mainnet) return ws.summary(entry);
    const deadline = Date.now() + (chain.network === Network.devnet ? 60000 : 120000);
    do {
      await refreshEntry(ws, chain, entry);
      if (!entry.pending) return ws.summary(entry);
      await delay(chain.network === Network.devnet ? 500 : 4000);
    } while (Date.now() < deadline);
  } catch (e) {
    logger.warn('Confirmation was interrupted: ' + (e as Error).message);
  }
  throw new Error(
    'Deployment pending ' +
      plan.txHash +
      '. Run offckb contract status --network ' +
      chain.network +
      ' --output ' +
      ws.root +
      ' before retrying.',
  );
}
