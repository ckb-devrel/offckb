import type { SubmissionProgress } from './results';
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
import { Plan, Receipt, findReceipt, sameReceipt } from './prepare';
import { Signature, checkSubmission, assertApproved } from './sign';
import { readLiveCell, UnavailableCell } from './verify-prepared';
import { Workspace, OwnershipConflict, RecordEntry, Submission, Version, latest } from './workspace';

export const CONFIRMATIONS = { devnet: 1, testnet: 2, mainnet: 24 };

async function hasDepth(chain: DeployChain, height: string, blockHash: string) {
  const [canonical, tip] = await Promise.all([
    callJsonRpc(chain.rpcUrl, 'get_block_hash', [height]),
    callJsonRpc(chain.rpcUrl, 'get_tip_block_number', []),
  ]);
  return canonical === blockHash && BigInt(tip) - BigInt(height) + BigInt(1) >= BigInt(CONFIRMATIONS[chain.network]);
}

async function confirmed(chain: DeployChain, hash: string) {
  const response = await callJsonRpc(chain.rpcUrl, 'get_transaction', [hash]);
  const status = response?.tx_status;
  if (status?.status !== 'committed' || !status.block_hash) return null;
  const tx = rpc.transactionTo(response.transaction);
  if (tx.hash() !== hash) throw new Error('RPC returned a different transaction.');
  let height = status.block_number;
  if (height == null) {
    const header = await callJsonRpc(chain.rpcUrl, 'get_header', [status.block_hash]);
    if (header === null) return null;
    height = header?.number;
  }
  if (typeof height !== 'string' || !/^0x[a-f0-9]+$/.test(height))
    throw new Error('Cannot determine confirmation height.');
  if (!(await hasDepth(chain, height, status.block_hash))) return null;
  return { blockHash: String(status.block_hash), height: String(height), tx };
}

async function checkedVersion(
  chain: DeployChain,
  name: string,
  hash: string,
  index: number,
  file: string,
  onUnavailable?: () => void,
): Promise<{ version: Version; spent: boolean; transaction: Plan['transaction'] } | null> {
  const verified = await confirmed(chain, hash);
  if (!verified) return null;
  const { tx, blockHash, height } = verified;
  const output = tx.outputs[index];
  if (!output) throw new Error('Unknown deployment output index');
  const { lock, type } = output;
  const data = tx.outputsData[index];
  if (!data || data === '0x') throw new Error('Expected non-empty code Cell data.');
  const dataHash = ccc.hashCkb(data);
  let spent = false;
  try {
    const live = await readLiveCell(chain.rpcUrl, ccc.OutPoint.from({ txHash: hash, index }));
    if (!live.cell.eq(output) || live.dataHash !== dataHash)
      throw new Error('Code Cell does not match the confirmed transaction.');
  } catch (error) {
    if (!(error instanceof UnavailableCell)) throw error;
    onUnavailable?.();
    spent = true;
  }
  // The same transaction may already be live again in a newer, shallow block.
  // Never attribute either a live or a spent result to a detached inclusion.
  if (!(await hasDepth(chain, height, blockHash))) return null;
  if (type && (type.args.length !== 66 || !type.eq({ ...TYPE_ID_SCRIPT.script, args: type.args })))
    throw new Error('Only plain and Type ID code Cells can be imported.');
  const size = BigInt(ccc.bytesFrom(data).length);
  return {
    spent,
    transaction: { ...rpc.transactionFrom(tx), witnesses: [] },
    version: {
      blockHash,
      height,
      file,
      migration: '',
      lock: rpc.scriptFrom(lock),
      receipt: {
        // Read-only legacy lookups need no filesystem-safe identifier.
        // Managed imports and writes validate their names at the workspace boundary.
        name,
        tx_hash: hash,
        index,
        type_id: type?.hash(),
        data_hash: dataHash,
        occupied_capacity: Number(computeDataOccupiedCapacityShannons(size)),
        min_cell_capacity: computeMinCellCapacityShannons(lock, type, size).toString(),
        cell_capacity: output.capacity.toString(),
      },
    },
  };
}

function reserves(other: RecordEntry, hash: string, index: number, typeId?: string | null) {
  const receipt = other.ownershipWithdrawn ? undefined : latest(other)?.receipt;
  const plan = other.pending?.plan;
  return (
    (receipt && ((receipt.tx_hash === hash && receipt.index === index) || (!!typeId && typeId === receipt.type_id))) ||
    (plan && ((plan.txHash === hash && index === 0) || (!!typeId && typeId === plan.typeId)))
  );
}

export function validOutputIndex(value: unknown) {
  return (
    (typeof value === 'number' || (typeof value === 'string' && /^(0x[0-9a-f]+|[0-9]+)$/i.test(value))) &&
    Number.isInteger(Number(value)) &&
    Number(value) >= 0 &&
    Number(value) <= 0xffffffff
  );
}

export function samePoint(point: { txHash: string; index: unknown }, hash: string, index: number) {
  return (
    typeof point.txHash === 'string' &&
    point.txHash.toLowerCase() === hash.toLowerCase() &&
    validOutputIndex(point.index) &&
    Number(point.index) === index
  );
}

function assertOwnership(
  ws: Workspace,
  entry: RecordEntry,
  hash: string,
  index: number,
  typeId?: string | null,
  historical = false,
) {
  for (const other of ws.entries(entry.network)) {
    // Historical resubmission never publishes or reassigns the output.
    // Only the exact same Cell may already be exported by an incumbent.
    const receipt = latest(other)?.receipt;
    if (
      historical &&
      receipt?.tx_hash === hash &&
      receipt.index === index &&
      (receipt.type_id ?? null) === (typeId ?? null)
    )
      continue;
    if (other !== entry && reserves(other, hash, index, typeId))
      throw new OwnershipConflict('Cell or Type ID is already tracked by another contract (' + other.id + ').');
  }
  for (const [name, script] of Object.entries(ws.legacyScripts(entry.network))) {
    if (name === entry.exportKey) continue;
    const point = script?.cellDeps?.[0]?.cellDep?.outPoint;
    if (historical && point && samePoint(point, hash, index)) continue;
    if (
      point &&
      (samePoint(point, hash, index) || (!!typeId && script?.hashType === 'type' && script.codeHash === typeId))
    )
      throw new OwnershipConflict('Cell already has an export key (' + name + '). Import its original migration.');
  }
}

// Local file ownership and the on-chain claim can change independently.
function updateClaims(ws: Workspace, entry: RecordEntry, receipt: Receipt) {
  let conflict: OwnershipConflict | undefined;
  try {
    assertOwnership(ws, entry, receipt.tx_hash, receipt.index, receipt.type_id);
    delete entry.ownershipWithdrawn;
  } catch (error) {
    if (!(error instanceof OwnershipConflict)) throw error;
    entry.ownershipWithdrawn = true;
    conflict = error;
  }
  const pathConflict = updateArtifactClaim(ws, entry);
  return conflict ?? pathConflict;
}

function updateArtifactClaim(ws: Workspace, entry: RecordEntry) {
  try {
    ws.assertArtifact(entry.network, entry.id, entry.file);
    delete entry.artifactWithdrawn;
  } catch (error) {
    if (!(error instanceof OwnershipConflict)) throw error;
    entry.artifactWithdrawn = true;
    return error;
  }
}

// Matching both identifiers prevents a newer release's signature from being
// selected for a restored predecessor. Retry also verifies the full approval.
function matchesVersion(release: Submission, version: Version) {
  return release.plan.txHash === version.receipt.tx_hash && release.plan.approvalDigest === version.approvalDigest;
}

class ExportConflict extends Error {}

// Keep a failed projection offline even if a later record or RPC fails.
// Only local projection errors can be collected during reconciliation.
function checkExport<T>(ws: Workspace, entry: RecordEntry, check: () => T) {
  try {
    return check();
  } catch (error) {
    entry.unavailable = 'export_conflict';
    ws.save();
    throw new ExportConflict(entry.id + ': ' + (error as Error).message);
  }
}

function promote(ws: Workspace, c: RecordEntry, version: Version, spent: boolean, progress?: SubmissionProgress) {
  const r = version.receipt;
  const active = latest(c);
  const replaceBinding = !!version.file;
  version.file ||= c.file;
  const replay = active && sameReceipt(active.receipt, r);
  if (replay) version.file = c.file;
  // A detached release keeps its original chain identity even when its
  // local artifact was reassigned. Never publish a conflicting binding.
  const prepareExport = () => {
    assertOwnership(ws, c, r.tx_hash, r.index, r.type_id);
    if (replay) updateArtifactClaim(ws, c);
    else ws.assertArtifact(c.network, c.id, version.file);
    ws.checkNames(c.network, c.id, c.exportKey);
    version.migration = replay
      ? active.migration
      : ws.migrationFor(c, version.receipt, c.pending ? 'release' : 'import');
    if (!c.pending || (replay && c.artifactWithdrawn)) return undefined;
    const previous = ws.snapshotBinding(c);
    ws.versionTarget(c, version, true);
    return previous;
  };
  const priorTomlSha256 = c.pending ? checkExport(ws, c, prepareExport) : prepareExport();
  c.file = version.file;
  if (replay) c.versions[c.versions.indexOf(active)] = version;
  else c.versions.push(version);
  if (!replay && active && c.replay && matchesVersion(c.replay, active))
    (c.previousReplays ??= {})[c.replay.plan.approvalDigest] = c.replay;
  c.replay = c.pending;
  delete c.pending;
  delete c.ownershipWithdrawn;
  if (!replay) delete c.artifactWithdrawn;
  c.unavailable = spent ? 'cell_spent' : c.artifactWithdrawn ? 'artifact_conflict' : undefined;
  ws.save({
    promotion: c.artifactWithdrawn ? undefined : c,
    priorTomlSha256,
    replaceBinding,
    onStatusReplaced: () => {
      if (progress && progress.txHash === version.receipt.tx_hash && ws.summary(c).usable) progress.published = true;
    },
  });
}

function sameChain(entry: RecordEntry, chain: DeployChain) {
  return (
    entry.network === chain.network &&
    entry.genesisHash === chain.genesisHash &&
    entry.instanceHash === chain.instanceHash
  );
}

function checkIntent(entry: RecordEntry, plan: Plan, digest?: string) {
  assertApproved(plan, digest);
  if (
    plan.contractId !== entry.id ||
    plan.name !== entry.exportKey ||
    plan.network !== entry.network ||
    plan.instanceHash !== entry.instanceHash ||
    plan.genesisHash !== entry.genesisHash ||
    rpc.transactionTo(plan.transaction).hash() !== plan.txHash
  )
    throw new Error('Release does not match the deployment record.');
}

async function refreshInclusion(chain: DeployChain, v: Version) {
  if (v.inclusion !== 'superseded') return;
  const inclusion = await confirmed(chain, v.receipt.tx_hash);
  if (inclusion) {
    v.height = inclusion.height;
    v.blockHash = inclusion.blockHash;
    delete v.inclusion;
  }
}

// A missing live Cell alone cannot distinguish a spend from a detached block.
// Keep the projection withdrawn if the canonicality check cannot finish.
export function withdrawForRevalidation(ws: Workspace, entry: RecordEntry) {
  if (entry.pending || entry.unavailable) return;
  entry.unavailable = 'revalidation_required';
  ws.save();
}

export async function refreshEntry(
  ws: Workspace,
  chain: DeployChain,
  entry: RecordEntry,
  progress?: SubmissionProgress,
) {
  if (!sameChain(entry, chain)) {
    entry.unavailable = 'chain_changed';
    return;
  }
  if (entry.archivePending) {
    checkExport(ws, entry, () => ws.archiveRollback(entry));
    if (!entry.pending && !latest(entry)) delete entry.unavailable;
    ws.save();
  }
  for (const v of entry.versions) await refreshInclusion(chain, v);
  const plan = entry.pending?.plan;
  const active = latest(entry);
  const hash = plan?.txHash ?? active?.receipt.tx_hash;
  if (!hash) return;
  const checked = await checkedVersion(
    chain,
    entry.exportKey,
    hash,
    plan ? 0 : active!.receipt.index,
    plan?.artifact.file ?? entry.file,
    !plan && active ? () => withdrawForRevalidation(ws, entry) : undefined,
  );
  if (!checked) {
    entry.unavailable = plan ? undefined : 'reorg_rollback';
    return;
  }
  const { version: v, spent } = checked;
  if (plan) {
    checkIntent(entry, plan, plan.approvalDigest);
    if (
      plan.artifact.dataHash !== v.receipt.data_hash ||
      (v.receipt.type_id ?? null) !== plan.typeId ||
      !rpc.scriptTo(v.lock).eq(rpc.scriptTo(plan.controlLock)) ||
      v.receipt.cell_capacity !== plan.outputCapacity
    )
      throw new Error('Confirmed deployment differs from the intended code, Type ID, capacity or lock.');
    v.approvalDigest = plan.approvalDigest;
    if (progress) progress.status = 'confirmed';
    promote(ws, entry, v, spent, progress);
  } else if (active) {
    if (!sameReceipt(active.receipt, v.receipt) || !rpc.scriptTo(active.lock).eq(rpc.scriptTo(v.lock)))
      throw new Error('Confirmed deployment differs from local records.');
    active.height = v.height;
    active.blockHash = v.blockHash;
    delete active.inclusion;
    if (!spent) {
      const conflict = updateClaims(ws, entry, v.receipt);
      if (conflict) {
        entry.unavailable = entry.ownershipWithdrawn ? 'ownership_conflict' : 'artifact_conflict';
        ws.save();
        throw conflict;
      }
    }
    if (!entry.ownershipWithdrawn && !entry.artifactWithdrawn)
      checkExport(ws, entry, () => ws.ensureVersion(entry, active));
    entry.unavailable = spent ? 'cell_spent' : undefined;
  }
}

export async function reconcile(ws: Workspace, chain: DeployChain) {
  if (ws.repairing(chain.network)) {
    logger.warn('split_export: repairing deployment exports from the journal and live Cells.');
    // Withdraw stale/pending keys before the first fallible RPC. Even saves
    // during promotion keep the network hidden until the full pass succeeds.
    ws.quarantine();
  }
  const entries = ws.entries(chain.network);
  // An obsolete legacy export may still point to a spent predecessor of
  // a pending Type ID upgrade. Check it before deciding ownership.
  const scripts = ws.legacyScripts(chain.network);
  const withdrawn = ws.withdrawnScripts(chain.network);
  // A live incumbent wins over an older, previously withdrawn alias.
  const candidates = new Set([...Object.keys(scripts), ...Object.keys(withdrawn)]);
  const claims = new Set<string>();
  const validHash = (v: unknown) => typeof v === 'string' && /^0x[0-9a-f]{64}$/.test(v);
  for (const name of candidates) {
    const script = scripts[name] ?? withdrawn[name];
    if (entries.some((c) => c.exportKey === name)) {
      delete withdrawn[name];
      continue;
    }
    const dep = script?.cellDeps?.[0]?.cellDep;
    if (!script || !dep || dep.depType !== 'code' || script.cellDeps.length !== 1) {
      if (ws.repairing(chain.network)) throw new Error('Cannot verify legacy export ' + name + ' during split repair.');
      continue;
    }
    const rawIndex = dep.outPoint?.index;
    if (!validOutputIndex(rawIndex)) throw new Error('Invalid legacy output index for ' + name);
    const point = ccc.OutPoint.from(dep.outPoint);
    const index = Number(point.index);

    const validScript =
      ['data', 'data1', 'data2', 'type'].includes(script.hashType) &&
      validHash(script.codeHash) &&
      (script.dataHash === undefined || validHash(script.dataHash));
    const checked = validScript ? await checkedVersion(chain, name, point.txHash, index, '') : null;
    const r = checked?.version.receipt;
    const id = r?.type_id;
    const claim = id ?? point.txHash + ':' + index;
    if (
      r &&
      !checked?.spent &&
      (script.hashType === 'type' ? !!id && id === script.codeHash : r.data_hash === script.codeHash) &&
      (script.dataHash === undefined || script.dataHash === r.data_hash) &&
      !entries.some((c) => c.id === name || reserves(c, point.txHash, index, id)) &&
      !claims.has(claim)
    ) {
      scripts[name] = script;
      // save() retires the private copy only after the export is on disk.
      claims.add(claim);
    } else if (Object.prototype.hasOwnProperty.call(scripts, name)) {
      withdrawn[name] = script;
      delete scripts[name];
      ws.save();
    }
  }
  const failures: string[] = [];
  // Persist each verified withdrawal before another RPC can fail. Keep the
  // original RPC error visible, and leave unchecked records untouched.
  for (const entry of entries) {
    const before = entry.unavailable;
    try {
      await refreshEntry(ws, chain, entry);
    } catch (e) {
      if (e instanceof ExportConflict) {
        failures.push(e.message);
        continue;
      }
      // A withdrawn historical claimant must not prevent the current owner
      // and unrelated contracts from being checked in this pass.
      if (!(e instanceof OwnershipConflict) || (!entry.ownershipWithdrawn && !entry.artifactWithdrawn)) {
        if (!failures.length) throw e;
        // A fatal RPC, journal or intent failure still stops the pass.
        failures.push(e instanceof Error ? e.message : String(e));
        throw Object.assign(new Error(failures.join('\n')), { cause: e });
      }
      logger.warn(entry.id + ': ' + e.message);
      continue;
    }
    if (entry.unavailable && before !== entry.unavailable) ws.save();
  }
  if (failures.length) {
    ws.save();
    throw new Error(failures.join('\n'));
  }
  ws.save({ verifiedNetwork: chain.network });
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

// Reserve hidden legacy keys until their own confirmed receipt is adopted.
// Case aliases must agree on both the output and script identity.
export function withdrawnForImport(ws: Workspace, network: Network, name: string, receipt?: Receipt) {
  const hidden = ws.journal.withdrawn?.[network] ?? {};
  const keys = Object.keys(hidden).filter((key) => ws.nameKey(key) === ws.nameKey(name));
  for (const key of keys) {
    const script = hidden[key];
    const dep = script?.cellDeps?.[0]?.cellDep;
    if (
      !receipt ||
      !script ||
      script.cellDeps?.length !== 1 ||
      dep?.depType !== 'code' ||
      !dep.outPoint ||
      !samePoint(dep.outPoint, receipt.tx_hash, receipt.index) ||
      (receipt.type_id ? script.hashType !== 'type' : !['data', 'data1', 'data2'].includes(script.hashType)) ||
      script.codeHash !== (receipt.type_id ?? receipt.data_hash) ||
      (script.dataHash !== undefined && script.dataHash !== receipt.data_hash)
    )
      throw new Error(
        `A withdrawn legacy export conflicts with ${name}. Run offckb contract status --network ${network} with the same --output and reconcile its ownership before deploying.`,
      );
  }
  return keys;
}

// Stage new bindings until preparation succeeds. An independently verified
// spend of a tracked Cell invalidates its export even if the import fails.
export async function stageImport(
  ws: Workspace,
  chain: DeployChain,
  id: string,
  receipt: Receipt | undefined,
  point: { txHash: string; index: number },
  file: string,
  key = receipt?.name ?? ws.entries(chain.network).find((c) => c.id === id)?.exportKey ?? id,
  managed = true,
  allowSpentPlain = false,
) {
  const entry = ws.lookup(chain.network, id, key);
  if (entry?.pending) throw new Error('Resolve the pending transaction before importing.');
  ws.assertArtifact(chain.network, id, file || entry?.file || '');
  if (entry?.archivePending) throw new Error('Run contract status to finish rollback recovery.');
  const current = entry && latest(entry);
  const recordSpend = () => {
    if (!entry || entry.unavailable === 'cell_spent') return;
    entry.unavailable = 'cell_spent';
    ws.save();
  };
  const result = await checkedVersion(chain, key, point.txHash, point.index, file);
  if (
    entry &&
    current &&
    sameChain(entry, chain) &&
    result?.spent &&
    sameReceipt(current.receipt, result.version.receipt)
  )
    recordSpend();
  if (
    !result ||
    (receipt && !sameReceipt(receipt, result.version.receipt)) ||
    (result.spent && !(allowSpentPlain && receipt && !result.version.receipt.type_id))
  )
    throw new Error('Migration does not match a confirmed live Cell.');
  const { version, spent } = result;
  const retiring = withdrawnForImport(ws, chain.network, key, version.receipt);
  const candidate = entry ?? newEntry(chain, id, key, file, managed);
  assertOwnership(ws, candidate, point.txHash, point.index, version.receipt.type_id);
  if (entry) {
    if (!sameChain(entry, chain)) throw new Error('Different deployment already registered.');
    if (current && !sameReceipt(current.receipt, version.receipt)) {
      // A verified external upgrade can advance a spent Type ID. Its lock
      // and Type ID must match our own, and the old output must still be spent.
      if (
        !current.receipt.type_id ||
        current.receipt.type_id !== version.receipt.type_id ||
        !rpc.scriptTo(current.lock).eq(rpc.scriptTo(version.lock))
      )
        throw new Error('Different deployment already registered.');
      const old = await checkedVersion(chain, key, current.receipt.tx_hash, current.receipt.index, entry.file);
      if (!old?.spent || !sameReceipt(current.receipt, old.version.receipt))
        throw new Error('Previous deployment is not confirmed spent.');
      recordSpend();
    }
  } else {
    const legacy = ws.scripts[chain.network][key]?.cellDeps?.[0]?.cellDep.outPoint;
    if (legacy && !samePoint(legacy, point.txHash, point.index)) throw new Error('Export key is already in use.');
    const existing = findReceipt('inspect', key, { network: chain.network, output: ws.root });
    if (existing && !sameReceipt(existing, version.receipt))
      throw new Error('A different migration already owns this export key.');
  }
  return {
    version,
    commit() {
      // Transfer ownership only when committing the verified import, never while staging siblings.
      for (const name of retiring) delete ws.journal.withdrawn![chain.network]![name];
      const refresh = current && sameReceipt(current.receipt, version.receipt);
      if (refresh && !file) {
        ws.assertArtifact(chain.network, id, candidate.file);
        if (spent) ws.ensureVersion(candidate, current);
        else checkExport(ws, candidate, () => ws.ensureVersion(candidate, current));
        delete candidate.artifactWithdrawn;
      }
      if (managed) candidate.managed = true;
      if (version.receipt.type_id && (!refresh || !current.approvalDigest))
        (candidate.importedTransactions ??= {})[version.receipt.tx_hash] = result.transaction;
      if (refresh) {
        current.blockHash = version.blockHash;
        current.height = version.height;
        delete current.inclusion;
        if (!spent) delete candidate.ownershipWithdrawn;
        candidate.unavailable = spent ? 'cell_spent' : undefined;
        if (file) ws.rebind(candidate, file);
        else ws.save();
      } else {
        if (!entry) ws.journal.contracts.push(candidate);
        promote(ws, candidate, version, spent);
      }
      return candidate;
    },
  };
}

export async function importVersion(
  ws: Workspace,
  chain: DeployChain,
  id: string,
  receipt: Receipt | undefined,
  point: { txHash: string; index: number },
  file: string,
  key?: string,
  managed = true,
) {
  return (await stageImport(ws, chain, id, receipt, point, file, key, managed, !!receipt && !receipt.type_id)).commit();
}

export function isSpentPlain(entry: RecordEntry) {
  const current = latest(entry);
  return entry.unavailable === 'cell_spent' && !!current && !current.receipt.type_id;
}

export function assertCurrent(entry: RecordEntry | undefined, chain: DeployChain, plainDeploy = false) {
  if (!entry) return;
  if (entry.archivePending) throw new Error('Run contract status to finish rollback recovery.');
  if (entry.pending) throw new Error('Deployment pending. Check contract status before deploying again.');
  const replaceable = plainDeploy && isSpentPlain(entry);
  if ((entry.unavailable && !replaceable) || !sameChain(entry, chain))
    throw new Error('Deployment unavailable on this chain. Run contract status and check the output directory.');
}

function approvedVersion(ws: Workspace, entry: RecordEntry, version: Version, approve: string) {
  const ref = version.approvalDigest && entry.previousReplays?.[version.approvalDigest];
  const release =
    entry.replay && matchesVersion(entry.replay, version)
      ? entry.replay
      : ref
        ? ws.readRecovery<Submission>(ref)
        : undefined;
  if (!release || !matchesVersion(release, version)) throw new Error('No approved release for this contract.');
  checkIntent(entry, release.plan, approve);
  return release;
}

function approvedRelease(ws: Workspace, entry: RecordEntry, chain: DeployChain, approve: string) {
  if (!sameChain(entry, chain)) throw new Error('Deployment belongs to a different chain.');
  if (entry.pending) {
    checkIntent(entry, entry.pending.plan, approve);
    return entry.pending;
  }
  const current = latest(entry);
  if (!current) throw new Error('No approved release for this contract.');
  return approvedVersion(ws, entry, current, approve);
}

function dependsOn(child: Plan, parent: Plan) {
  return (
    child.txHash !== parent.txHash &&
    child.transaction.inputs.some(
      ({ previous_output: p }) => p.tx_hash === parent.txHash && !!parent.transaction.outputs[Number(p.index)],
    )
  );
}

// Keep retry selection and input reservations tied to the same set of
// direct dependents, even when a parent's ID now has a newer release.
function* dependents(ws: Workspace, entries: RecordEntry[]) {
  for (const entry of entries) {
    for (const version of entry.versions) {
      if (version.inclusion === 'superseded' && version.approvalDigest)
        yield { entry, replay: version, child: approvedVersion(ws, entry, version, version.approvalDigest).plan };
    }
    const active = latest(entry);
    let child = entry.pending?.plan;
    if (child) checkIntent(entry, child, child.approvalDigest);
    else if (entry.unavailable === 'reorg_rollback' && active?.approvalDigest && !active.inclusion)
      child = approvedVersion(ws, entry, active, active.approvalDigest).plan;
    else continue;
    yield { entry, child, replay: undefined };
  }
}

// Resolve a recovery dependency by the transaction that created the input.
// The approval may live under a different ID or in a private recovery file.
function assertFreeInputs(ws: Workspace, chain: DeployChain, plan: Plan) {
  const entries = ws.entries(chain.network).filter((c) => sameChain(c, chain));
  const inputs = new Set(plan.transaction.inputs.map(({ previous_output: p }) => p.tx_hash + ':' + p.index));
  const parents = new Set<string>();
  function reserve(reserved: Plan) {
    if (reserved.contractId === plan.contractId && reserved.approvalDigest === plan.approvalDigest) return;
    if (reserved.transaction.inputs.some(({ previous_output: p }) => inputs.has(p.tx_hash + ':' + p.index)))
      throw new Error('An input is reserved by another pending deployment.');
  }
  for (const { child } of dependents(ws, entries)) {
    reserve(child);
    for (const { previous_output } of child.transaction.inputs) parents.add(previous_output.tx_hash);
  }
  if (!parents.size) return;
  for (const owner of entries) {
    for (const version of owner.versions) {
      if (version.inclusion !== 'conflicted' && version.approvalDigest && parents.has(version.receipt.tx_hash))
        reserve(approvedVersion(ws, owner, version, version.approvalDigest).plan);
    }
  }
}

async function refreshForRetry(ws: Workspace, chain: DeployChain, entry: RecordEntry) {
  try {
    await refreshEntry(ws, chain, entry);
  } catch (error) {
    // A confirmed but locally withdrawn version does not require another
    // broadcast and must not prevent a historical dependency from replaying.
    if (!(error instanceof OwnershipConflict) || entry.pending || entry.unavailable !== 'artifact_conflict')
      throw error;
    return;
  }
  ws.save();
}

// A transaction being replayed may supply another ID's current export.
// Keep that owner's claim, but require a fresh live Cell check before reuse.
function withdrawTransaction(ws: Workspace, network: Network, hash: string) {
  const entries = ws.entries(network);
  for (const c of entries) {
    if (!c.pending && latest(c)?.receipt.tx_hash === hash) c.unavailable ??= 'revalidation_required';
  }
  const scripts = ws.legacyScripts(network);
  for (const [name, script] of Object.entries(scripts)) {
    if (entries.some((c) => c.exportKey === name)) continue;
    if (script?.cellDeps?.[0]?.cellDep?.outPoint?.txHash?.toLowerCase() !== hash) continue;
    ws.withdrawnScripts(network)[name] = script;
    delete scripts[name];
  }
  ws.save();
}

async function retryPredecessor(
  ws: Workspace,
  chain: DeployChain,
  entry: RecordEntry,
  current: Version,
  approve: string,
) {
  ws.requireReconciled(chain.network);
  if (!sameChain(entry, chain)) throw new Error('Deployment belongs to a different chain.');
  const release = approvedVersion(ws, entry, current, approve);
  const { plan, signature } = release;
  const active = latest(entry);
  const entries = ws.entries(chain.network).filter((c) => sameChain(c, chain));
  const children = [...dependents(ws, entries)].filter(({ child }) => dependsOn(child, plan));
  if (!children.length && current.inclusion !== 'superseded' && !entry.pending && active?.approvalDigest) {
    const child = approvedVersion(ws, entry, active, active.approvalDigest).plan;
    if (dependsOn(child, plan)) children.push({ entry, child, replay: undefined });
  }
  if (!children.length && current.inclusion !== 'superseded')
    throw new Error('No pending or detached successor depends on this predecessor.');
  let needed = current.inclusion === 'superseded';
  for (const { entry: owner, replay, child } of children) {
    if (replay) {
      // An independent release under the same ID can have a different
      // owner. Its availability is irrelevant to this historical input.
      await refreshInclusion(chain, replay);
      ws.save();
      if (replay.inclusion === 'superseded') needed = true;
    } else {
      await refreshForRetry(ws, chain, owner);
      const pending = owner.pending?.plan;
      if (
        pending
          ? pending.txHash === child.txHash
          : owner.unavailable === 'reorg_rollback' && latest(owner)?.receipt.tx_hash === child.txHash
      )
        needed = true;
    }
  }
  if (!needed) return ws.summary(entry);
  withdrawTransaction(ws, chain.network, plan.txHash);
  const known = await callJsonRpc(chain.rpcUrl, 'get_transaction', [plan.txHash]);
  if (known !== null && !['unknown', 'rejected'].includes(known?.tx_status?.status)) {
    const inclusion = await confirmed(chain, plan.txHash);
    if (inclusion) {
      current.height = inclusion.height;
      current.blockHash = inclusion.blockHash;
      delete current.inclusion;
    } else current.inclusion = 'superseded';
    ws.save();
    return { ...ws.summary(entry), predecessor: { txHash: plan.txHash, status: 'known' } };
  }
  if (
    current.receipt.index !== 0 ||
    current.receipt.data_hash !== plan.artifact.dataHash ||
    (current.receipt.type_id ?? null) !== plan.typeId ||
    !rpc.scriptTo(current.lock).eq(rpc.scriptTo(plan.controlLock))
  )
    throw new Error('Historical receipt does not match the approved deployment.');
  assertOwnership(ws, entry, plan.txHash, 0, plan.typeId, true);
  assertFreeInputs(ws, chain, plan);
  const tx = await checkSubmission(chain, plan, signature);
  // Preserve the pending or detached successor, its approval and its
  // reservations even if the predecessor broadcast is interrupted.
  current.inclusion = 'superseded';
  const retried = { ...release, attempts: release.attempts + 1 };
  if (active === current) entry.replay = retried;
  else (entry.previousReplays ??= {})[approve] = retried;
  ws.save();
  const result = await callJsonRpc(chain.rpcUrl, 'send_transaction', [tx]);
  if (result !== plan.txHash) throw new Error('Unexpected predecessor transaction hash returned by node.');
  return { ...ws.summary(entry), predecessor: { txHash: plan.txHash, status: 'submitted' } };
}

function versionForApproval(entry: RecordEntry, approve: string) {
  const matches = entry.versions.filter((v) => v.approvalDigest === approve);
  return matches.filter((v) => v.inclusion !== 'conflicted').at(-1) ?? matches.at(-1);
}

export async function retryRelease(ws: Workspace, chain: DeployChain, id: string, approve: string) {
  const entry = ws.entries(chain.network).find((c) => c.id === id);
  if (!entry) throw new Error('Unknown contract ID.');
  const successor =
    entry.pending?.plan.approvalDigest ?? (entry.ownershipWithdrawn ? undefined : latest(entry)?.approvalDigest);
  const predecessor = approve && successor !== approve && versionForApproval(entry, approve);
  if (predecessor && predecessor.inclusion === 'conflicted')
    throw new Error('Release already retired by a confirmed conflict.');
  if (predecessor) return retryPredecessor(ws, chain, entry, predecessor, approve);
  const { plan, signature } = approvedRelease(ws, entry, chain, approve);
  return publish(ws, chain, plan, signature, entry.managed, true);
}

// A dependent transaction can become impossible without a direct double
// spend. Require the approved parent transaction itself, not a guessed link
// from a filename or a transaction supplied by the RPC.
function approvedAncestor(ws: Workspace, chain: DeployChain, child: Plan, approve: string) {
  for (const owner of ws.entries(chain.network)) {
    if (!sameChain(owner, chain)) continue;
    let plan: Plan;
    const version = versionForApproval(owner, approve);
    if (owner.pending?.plan.approvalDigest === approve) {
      plan = owner.pending.plan;
      checkIntent(owner, plan, approve);
    } else if (version) {
      plan = approvedVersion(ws, owner, version, approve).plan;
    } else {
      const conflict = owner.conflicts?.filter((c) => c.approvalDigest === approve).at(-1);
      const ref = conflict && owner.previousReplays?.[approve];
      if (!ref) continue;
      plan = ws.readRecovery<Submission>(ref).plan;
      checkIntent(owner, plan, approve);
      if (plan.txHash !== conflict.txHash) throw new Error('Retired transaction does not match the approved parent.');
    }
    if (dependsOn(child, plan)) return { owner, plan };
  }
  throw new Error('Expected a separately approved managed transaction providing an input to this release.');
}

async function requireAbsent(chain: DeployChain, hash: string) {
  const original = await callJsonRpc(chain.rpcUrl, 'get_transaction', [hash]);
  if (original !== null && !['unknown', 'rejected'].includes(original?.tx_status?.status))
    throw new Error('The original transaction may still be active.');
}

// An absent transaction or a dead input alone cannot prove failure. Require
// a distinct canonical transaction spending a specific approved input.
export async function recoverConflict(
  ws: Workspace,
  chain: DeployChain,
  id: string,
  approve: string,
  conflictingTx: string,
  ancestorApprove?: string,
) {
  const entry = ws.entries(chain.network).find((c) => c.id === id);
  if (!entry) throw new Error('Unknown contract ID.');
  ws.requireReconciled(chain.network);
  if (!sameChain(entry, chain)) throw new Error('Deployment belongs to a different chain.');
  if (entry.archivePending) throw new Error('Run contract status to finish rollback recovery.');
  const current = latest(entry);
  const approved = versionForApproval(entry, approve);
  const historical =
    approved?.inclusion === 'superseded' &&
    (approved !== current || (entry.pending && entry.pending.plan.txHash !== approved.receipt.tx_hash))
      ? approved
      : undefined;
  const imported = !historical && !entry.pending && !current?.approvalDigest ? current : undefined;
  const ref = imported && entry.importedTransactions?.[imported.receipt.tx_hash];
  const source = ref ? ws.readRecovery<Plan['transaction']>(ref) : undefined;
  if (imported && !source) throw new Error('No approved release for this contract.');
  const release = historical
    ? approvedVersion(ws, entry, historical, approve)
    : imported
      ? undefined
      : approvedRelease(ws, entry, chain, approve);
  const txHash = imported?.receipt.tx_hash ?? release!.plan.txHash;
  if (imported && approve !== txHash) throw new Error('Approve the exact orphaned imported transaction hash.');
  if (imported && rpc.transactionTo(source!).hash() !== txHash)
    throw new Error('Imported transaction does not match its hash.');
  if (ancestorApprove !== undefined && !release)
    throw new Error('Ancestor recovery requires an approved managed release.');
  const parent =
    ancestorApprove !== undefined ? approvedAncestor(ws, chain, release!.plan, ancestorApprove) : undefined;
  const inputs = parent?.plan.transaction.inputs ?? (imported ? source!.inputs : release!.plan.transaction.inputs);
  if (!/^0x[0-9a-f]{64}$/.test(conflictingTx) || conflictingTx === txHash || conflictingTx === parent?.plan.txHash)
    throw new Error('Specify a distinct conflicting transaction hash.');
  await chain.verify();
  const evidence = await confirmed(chain, conflictingTx);
  if (
    !evidence ||
    !evidence.tx.inputs.some((i) => inputs.some((p) => i.previousOutput.eq(rpc.outPointTo(p.previous_output))))
  )
    throw new Error('No confirmed transaction spending an approved input.');
  await requireAbsent(chain, txHash);
  if (parent) await requireAbsent(chain, parent.plan.txHash);
  if (imported) {
    const prior = latest(entry, imported);
    if (
      !prior ||
      !prior.receipt.type_id ||
      prior.receipt.type_id !== imported.receipt.type_id ||
      !rpc.scriptTo(prior.lock).eq(rpc.scriptTo(imported.lock))
    )
      throw new Error('No matching Type ID predecessor.');
    const live = await checkedVersion(chain, entry.exportKey, prior.receipt.tx_hash, prior.receipt.index, prior.file);
    if (
      !live ||
      !sameReceipt(prior.receipt, live.version.receipt) ||
      !rpc.scriptTo(prior.lock).eq(rpc.scriptTo(live.version.lock))
    )
      throw new Error('Expected a confirmed live predecessor with the same lock and Type ID.');
    if (live.spent) {
      // A competing external upgrade can spend the predecessor itself.
      // Verify the successor without exporting it until explicit import.
      const point = ccc.OutPoint.from({ txHash: prior.receipt.tx_hash, index: prior.receipt.index });
      const idx = evidence.tx.outputs.findIndex((o) => o.type?.hash() === prior.receipt.type_id);
      const replacement =
        idx >= 0 && evidence.tx.inputs.some((i) => i.previousOutput.eq(point))
          ? await checkedVersion(chain, entry.exportKey, conflictingTx, idx, entry.file)
          : null;
      if (
        !replacement ||
        replacement.spent ||
        replacement.version.receipt.type_id !== prior.receipt.type_id ||
        !rpc.scriptTo(prior.lock).eq(rpc.scriptTo(replacement.version.lock))
      )
        throw new Error('Expected a live predecessor or a confirmed live replacement with the same lock and Type ID.');
    }
  }
  await chain.verify();
  if (!(await hasDepth(chain, evidence.height, evidence.blockHash)))
    throw new Error('Conflicting transaction is no longer canonical.');
  const rolledBack =
    current?.receipt.tx_hash === txHash ? entry.versions.splice(entry.versions.indexOf(current), 1)[0] : undefined;
  // A child may reference change from a transaction that never reached
  // local promotion. Keep its approval selectable even after retirement.
  if (release) (entry.previousReplays ??= {})[approve] = release;
  if (rolledBack) {
    delete entry.replay;
    const previous = latest(entry);
    entry.file = previous?.file ?? entry.file;
    // Reserve an unavailable predecessor unless another owner already has
    // its identity. Liveness alone cannot release a Type ID or artifact path.
    if (previous) updateClaims(ws, entry, previous.receipt);
    entry.archivePending = true;
  }
  // Persist a stable destination before the first file move. The same
  // transaction can be confirmed, imported and retired again after a reorg.
  const retired = rolledBack ?? historical;
  if (retired) {
    const count = entry.conflicts?.filter((c) => c.txHash === txHash).length ?? 0;
    retired.archiveDirectory = count ? txHash + '-' + (count + 1) : txHash;
  }
  (entry.conflicts ??= []).push({
    txHash,
    approvalDigest: approve,
    attempts: release?.attempts ?? 0,
    conflictingTx,
    blockHash: evidence.blockHash,
    rolledBack,
    ancestor: parent ? { txHash: parent.plan.txHash, approvalDigest: parent.plan.approvalDigest } : undefined,
  });
  if (parent && latest(parent.owner)?.receipt.tx_hash === parent.plan.txHash)
    parent.owner.unavailable = 'reorg_rollback';
  if (historical) {
    historical.inclusion = 'conflicted';
    entry.archivePending = true;
    ws.save();
    ws.archiveRollback(entry);
    ws.save();
    return { ...ws.summary(entry), predecessor: { txHash, status: 'conflicted' } };
  }
  delete entry.pending;
  entry.unavailable = latest(entry) ? 'revalidation_required' : undefined;
  ws.save();
  await refreshEntry(ws, chain, entry);
  ws.save();
  return ws.summary(entry);
}

export async function historicalStatus(ws: Workspace, chain: DeployChain, hash: string) {
  const records = [];
  let inclusion: Awaited<ReturnType<typeof confirmed>> | undefined;
  for (const c of ws.entries(chain.network)) {
    const current = ws.summary(c);
    const excluded = new Set<number>();
    if (current.txHash === hash) {
      if (c.pending) excluded.add(0);
      else if (current.lastConfirmed) excluded.add(current.lastConfirmed.index);
    }
    const matches = new Map<number, { approvalDigest?: string; retired: boolean }>();
    // Retired attempts are a fallback. The same output can be approved
    // again, so the latest non-retired version wins for each index.
    for (const v of c.conflicts ?? []) {
      if (v.txHash === hash)
        matches.set(v.rolledBack?.receipt.index ?? 0, { approvalDigest: v.approvalDigest, retired: true });
    }
    for (const v of c.versions) {
      if (v.receipt.tx_hash !== hash) continue;
      const retired = v.inclusion === 'conflicted';
      if (!retired || !matches.has(v.receipt.index))
        matches.set(v.receipt.index, { approvalDigest: v.approvalDigest, retired });
    }
    for (const [index, match] of matches) {
      if (excluded.has(index)) continue;
      const same = sameChain(c, chain);
      if (same && inclusion === undefined) inclusion = await confirmed(chain, hash);
      const verified = same ? inclusion : null;
      records.push({
        network: chain.network,
        id: c.id,
        txHash: hash,
        index,
        status: 'historical',
        usable: false,
        inclusion: verified ? 'confirmed' : match.retired ? 'conflicted' : 'unconfirmed',
        blockHash: verified?.blockHash,
        height: verified?.height,
        approvalDigest: match.approvalDigest,
        current,
      });
    }
  }
  return records;
}

export function statusHint(network: Network, output: string) {
  // A path displayed for reference is not a quoted shell argument.
  return `Run offckb contract status --network ${network} --output <directory>.\nOutput directory: ${output}`;
}

export async function publish(
  ws: Workspace,
  chain: DeployChain,
  plan: Plan,
  signature: Signature,
  managed: boolean,
  retry = false,
  progress: SubmissionProgress = {},
) {
  let entry = ws.lookup(chain.network, plan.contractId, plan.name);
  let attempts = 0;
  if (retry) {
    if (!entry) throw new Error('Unknown contract ID.');
    const release = approvedRelease(ws, entry, chain, plan.approvalDigest);
    assertApproved(plan, release.plan.approvalDigest);
    attempts = release.attempts;
    if (release.signature.signature !== signature.signature)
      throw new Error('Only the exact pending transaction can be retried.');
    await refreshForRetry(ws, chain, entry);
    if (!entry.pending && entry.unavailable !== 'reorg_rollback') return ws.summary(entry);
    const known = await callJsonRpc(chain.rpcUrl, 'get_transaction', [plan.txHash]);
    if (known !== null && !['unknown', 'rejected'].includes(known?.tx_status?.status)) return ws.summary(entry);
  } else {
    assertCurrent(entry, chain, plan.action === 'deploy' && !plan.typeId);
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
  }
  assertFreeInputs(ws, chain, plan);
  const active = entry && latest(entry);
  const candidate = entry ?? newEntry(chain, plan.contractId, plan.name, plan.artifact.file, managed);
  const replay = retry && active?.receipt.tx_hash === plan.txHash;
  if (replay && entry) {
    if (!updateArtifactClaim(ws, entry)) ws.versionTarget(entry, active);
  } else {
    ws.assertArtifact(chain.network, plan.contractId, plan.artifact.file);
    ws.migrationFor(candidate, {
      name: plan.name,
      tx_hash: plan.txHash,
      index: 0,
      data_hash: plan.artifact.dataHash,
      type_id: plan.typeId ?? undefined,
    });
  }
  const tx = await checkSubmission(chain, plan, signature);
  assertOwnership(ws, candidate, plan.txHash, 0, plan.typeId);
  const priorTomlSha256 =
    replay && candidate.artifactWithdrawn ? undefined : ws.snapshotBinding(candidate, plan.artifact.file);
  if (!entry) ws.journal.contracts.push(candidate);
  entry = candidate;
  if (managed) entry.managed = true;
  delete entry.unavailable;
  entry.pending = {
    plan,
    signature,
    attempts: attempts + 1,
    priorTomlSha256,
  };
  try {
    ws.save({
      onJournalReplaced: () => {
        progress.txHash = plan.txHash;
        progress.status = 'unsent';
      },
    });
  } catch (error) {
    if (progress.status !== 'unsent') throw error;
    throw new Error(
      'Replaced the journal for ' +
        plan.txHash +
        ' but did not broadcast it. ' +
        statusHint(chain.network, ws.root) +
        ' ' +
        (error as Error).message,
    );
  }
  logger.info('Submitting ' + plan.name + ' ' + plan.txHash);
  try {
    // Only a persisted intent can reach the RPC. A lost response leaves submission uncertain.
    progress.status = 'uncertain';
    const returned = await callJsonRpc(chain.rpcUrl, 'send_transaction', [tx]);
    if (returned !== plan.txHash) throw new Error('Unexpected transaction hash returned by node.');
    progress.status = 'pending';
    // Mainnet finality typically outlasts an interactive command. The durable
    // intent is enough for status to resume without another signature or send.
    if (chain.network === Network.mainnet) return ws.summary(entry);
    const deadline = Date.now() + (chain.network === Network.devnet ? 60000 : 120000);
    do {
      await refreshEntry(ws, chain, entry, progress);
      if (!entry.pending) return ws.summary(entry);
      await delay(chain.network === Network.devnet ? 500 : 4000);
    } while (Date.now() < deadline);
  } catch (e) {
    if (progress.published)
      throw new Error(
        `Confirmed ${plan.txHash} and published deployment records, but sync or cleanup failed. ${statusHint(chain.network, ws.root)} ${(e as Error).message}`,
      );
    if ((progress as SubmissionProgress).status === 'confirmed')
      throw new Error(
        'Confirmed ' +
          plan.txHash +
          ' but failed to save deployment records. ' +
          statusHint(chain.network, ws.root) +
          ' ' +
          (e as Error).message,
      );
    logger.warn('Confirmation was interrupted: ' + (e as Error).message);
  }
  throw new Error(`Deployment pending ${plan.txHash}. Check before retrying. ${statusHint(chain.network, ws.root)}`);
}
