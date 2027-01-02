import { BatchFailure, batchResult, BatchRelease, SubmissionProgress } from './results';
import { isBuiltInDevKey } from '../util/fork-safety';
import { activeBinding, checkDirectoryMode, missingManagedBuild } from './mode';
import path from 'node:path';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as rpc } from '@ckb-ccc/core/advanced';
import { Network } from '../type/base';
import { logger } from '../util/logger';
import { normalizePrivKey } from '../util/validator';
import { formatShannonsInCkb } from './capacity';
import { deploymentChain, networkOf } from './chain';
import { withDeployTool } from './ckb-cli';
import { addressForKey, safeName } from './identity';
import { findReceipt, prepareContract, PrepareOptions, readReceipt, selectContract, Selection } from './prepare';
import {
  assertCurrent,
  isSpentPlain,
  stageImport,
  publish,
  refreshEntry,
  statusHint,
  withdrawForRevalidation,
  withdrawnForImport,
} from './release';
import { deploymentArtifactPath } from './toml';
import { UnavailableCell } from './verify-prepared';
import { signPlan } from './sign';
import { artifactKeys, latest, RecordEntry, Workspace, withOutputLock } from './workspace';

function managedDirectoryError(ws: Workspace, owner: RecordEntry, typeId = false) {
  const { usable, lastConfirmed, reason } = ws.summary(owner);
  const recovered =
    reason === 'input_conflict' && !owner.unavailable && !owner.ownershipWithdrawn && !owner.artifactWithdrawn;
  const prefix = `Exclude managed contract ${owner.id} from directory runs. Use offckb contract`;
  const options = 'with the same --network and --output.';
  if (owner.pending || owner.archivePending || !(usable || isSpentPlain(owner) || recovered))
    return new Error(`${prefix} status for this ID ${options}`);

  const command = lastConfirmed?.type_id ? 'upgrade' : 'deploy';
  const mode = !lastConfirmed && typeId ? ' --type-id' : '';
  return new Error(
    `${prefix} ${command} <artifact> --id <id>${mode} ${options} ` +
      'Verify the artifact and ID before proceeding. For a new contract, choose a different filename and ID.' +
      (typeId && lastConfirmed && !lastConfirmed.type_id
        ? ' The existing plain deployment cannot become a Type ID.'
        : ''),
  );
}

function selection(
  ws: Workspace,
  action: string,
  target: string,
  opt: PrepareOptions & { firstOnly?: boolean },
  legacy = false,
): Selection {
  const network = networkOf(opt.network);
  const entries = ws.entries(network);
  const byId = !legacy ? entries.find((e) => e.id === target && !opt.id) : undefined;
  const artifact = byId ? byId.file : target;
  if (!artifact) throw new Error('Specify a built artifact path and --id for this imported contract.');
  const base = safeName(path.basename(artifact));
  const file = deploymentArtifactPath(artifact);
  const explicit = opt.migration ? readReceipt(opt.migration) : undefined;
  // A scan selects a file, never an ID shortcut. Reuse a managed binding
  // only when the recorded project path agrees with the selected build.
  const bound = legacy ? entries.filter((c) => activeBinding(c) && c.file === file) : [];
  if (bound.length > 1)
    throw new Error('Ambiguous artifact ownership. Exclude this file with --exclude and check offckb contract status.');
  const named = legacy
    ? entries.find((c) => [c.exportKey, c.id].some((n) => ws.nameKey(n) === ws.nameKey(base)))
    : undefined;
  const binding = bound[0];
  if (binding && named && binding !== named)
    throw new Error(
      `This artifact belongs to another deployment (${binding.id}). Exclude it with --exclude or run offckb contract ${latest(binding)?.receipt.type_id ? 'upgrade' : 'deploy'} <artifact> --id ${JSON.stringify(binding.id)} with the same --network and --output after checking ownership.`,
    );
  const owner = binding?.managed ? binding : named?.managed ? named : undefined;
  if (
    owner &&
    (Object.keys(ws.scripts[network]).some((key) => key !== owner.exportKey && ws.nameKey(key) === ws.nameKey(base)) ||
      (ws.nameKey(owner.exportKey) !== ws.nameKey(base) && findReceipt('inspect', base, { network, output: ws.root })))
  )
    throw new Error(
      `Artifact basename conflicts with a legacy deployment. Run offckb contract status ${JSON.stringify(owner.id)} with the same --network and --output. Verify ownership before using offckb contract ${latest(owner)?.receipt.type_id ? 'upgrade' : 'deploy'} <artifact> --id ${JSON.stringify(owner.id)} with those options.`,
    );
  const id = safeName(opt.id ?? byId?.id ?? owner?.id ?? explicit?.name ?? base);
  const entry = entries.find((c) => c.id === id);
  const name = entry?.exportKey ?? explicit?.name ?? base;
  if (
    (legacy && ws.nameKey(base) !== ws.nameKey(name) && ws.hasWithdrawnName(network, base)) ||
    (ws.nameKey(id) !== ws.nameKey(name) && ws.hasWithdrawnName(network, id))
  )
    throw new Error(
      `A withdrawn legacy export conflicts with ${base}. Run offckb contract status --network ${network} with the same --output and reconcile its ownership before deploying.`,
    );
  ws.lookup(network, id, name);
  ws.assertArtifact(network, id, file);
  if (owner && (!activeBinding(owner) || owner.file !== file || !ws.summary(owner).usable || owner.archivePending))
    throw managedDirectoryError(ws, owner, opt.typeId);
  if (!(entry && (opt.id || byId)) && entries.some((c) => c !== entry && (c.exportKey === base || c.id === base)))
    throw new Error(
      legacy
        ? 'This artifact belongs to another deployment. Exclude it with --exclude and check offckb contract status.'
        : 'This artifact belongs to another deployment. Specify its --id.',
    );
  if (entry?.pending)
    throw new Error(
      `Deployment is pending for ${id}. Run offckb contract status --network ${network} with the same --output before deploying again.`,
    );

  const known = entry && latest(entry)?.receipt;
  if (explicit && action !== 'upgrade') throw new Error('--migration requires prepare upgrade');
  if (entry && known && !entry.file) {
    try {
      ws.snapshotBinding(entry, file);
    } catch (error) {
      throw new Error(
        (error as Error).message + '. Check the legacy record or reimport it with --artifact before upgrading.',
      );
    }
  }
  if (
    known &&
    explicit &&
    (explicit.name !== name ||
      explicit.tx_hash !== known.tx_hash ||
      explicit.index !== known.index ||
      explicit.type_id !== known.type_id ||
      explicit.data_hash !== known.data_hash)
  )
    throw new Error('Selected migration conflicts with the current version.');
  // A conflict can orphan a formerly confirmed first release. Its legacy
  // migration remains historical and cannot select the next deployment.
  const prior = known ?? explicit ?? (entry ? undefined : findReceipt('inspect', name, { network, output: ws.root }));
  withdrawnForImport(ws, network, name, prior);
  if (!prior && Object.keys(ws.scripts[network]).some((key) => ws.nameKey(key) === ws.nameKey(name)))
    throw new Error('Export key already exists without a matching receipt. Import it first.');
  if (legacy && prior) {
    checkDirectoryMode(name, !!prior.type_id, !!opt.typeId, opt.firstOnly);
    if (prior.type_id) action = 'upgrade';
  }
  if (legacy && opt.typeId && !prior && missingManagedBuild(entries))
    throw new Error(
      `Cannot create a new Type ID for ${name} in a directory run because a managed contract has a missing or unbound artifact on ${network}. ` +
        'For a new contract use offckb contract deploy <artifact> --type-id with the same --network and --output. For an existing Type ID verify the artifact and ID, then use offckb contract upgrade <artifact> --id <id>.',
    );
  if (action === 'deploy' && prior?.type_id)
    throw new Error('This name belongs to a Type ID. Use contract upgrade or choose a new name.');
  if (action === 'deploy' && prior && opt.typeId)
    throw new Error('A plain deployment already uses this name. Choose a new artifact name for a new Type ID.');
  if (action === 'upgrade' && !prior?.type_id) throw new Error('Upgrade requires an existing Type ID migration.');
  return selectContract(
    action,
    artifact,
    { ...opt, id },
    { name, receipt: action === 'upgrade' ? prior : undefined, legacy: legacy && !owner },
  );
}

export async function preview(action: string, artifact: string, opt: PrepareOptions, reserved: ReadonlySet<string>) {
  const ws = new Workspace(path.resolve(opt.output ?? 'deployment'));
  const selected = selection(ws, action, artifact, opt);
  return withDeployTool(
    reserved,
    async (tool) => {
      assertCurrent(ws.lookup(tool.network, selected.id, selected.name), tool, !selected.typeId);
      return prepareContract(tool, selected);
    },
    networkOf(opt.network),
  );
}

export function assertDistinctTargets(ws: Workspace, selected: Pick<Selection, 'id' | 'name' | 'file'>[]) {
  const names = new Set<string>();
  const artifacts = new Set<string>();
  for (const item of selected) {
    const id = ws.nameKey(item.id);
    const key = ws.nameKey(item.name);
    if (names.has(id) || names.has(key)) throw new Error('Duplicate deployment target');
    names.add(id);
    names.add(key);
    for (const key of artifactKeys(item.file)) {
      if (artifacts.has(key)) throw new Error('Duplicate deployment artifact: ' + item.file);
      artifacts.add(key);
    }
  }
}

export function claimReceipt(claims: Set<string>, receipt: { tx_hash: string; index: number; type_id?: string }) {
  const point = receipt.tx_hash + ':' + receipt.index;
  if (claims.has(point) || (receipt.type_id && claims.has(receipt.type_id)))
    throw new Error('Duplicate deployment Cell or Type ID in batch.');
  claims.add(point);
  if (receipt.type_id) claims.add(receipt.type_id);
}

interface UnchangedPublication {
  generation: number;
  release: BatchRelease;
}

function reconcileBatchFailure(
  root: string,
  network: Network,
  releases: BatchRelease[],
  item: Selection,
  progress: SubmissionProgress,
  unchanged?: UnchangedPublication,
) {
  // A later interrupted save can invalidate the whole network projection.
  // Inspect the same generation a reader will see, still under the lock.
  let disk: Workspace | undefined;
  try {
    disk = new Workspace(root);
  } catch (readError) {
    logger.warn('Could not verify published deployment records: ' + String(readError));
  }
  const entries = new Map(disk?.entries(network).map((entry) => [entry.id, entry]));
  const usable = (release: BatchRelease) => {
    const entry = entries.get(release.id);
    if (!disk || !entry) return false;
    const current = disk.summary(entry);
    return current.usable && current.txHash === release.txHash && !!disk.scripts[network][entry.exportKey];
  };
  const adopted =
    unchanged &&
    disk &&
    disk.journal.generation > unchanged.generation &&
    entries.get(item.id)?.file === item.file &&
    usable(unchanged.release);
  if (adopted && unchanged) releases.push({ ...unchanged.release, usable: true });
  else if (progress.status)
    releases.push({
      id: item.id,
      status: progress.status,
      txHash: progress.txHash,
      usable: !!progress.published,
    });
  for (const release of releases) {
    if ((release.status === 'confirmed' || release.status === 'unchanged') && !usable(release)) {
      release.usable = false;
      if ('reason' in release && disk?.repairing(network)) release.reason = 'split_export';
    }
  }
  return !!adopted;
}

export async function runDeployments(
  targets: string[],
  action: string,
  options: PrepareOptions & { privkeyFile?: string | null; skipped?: number; firstOnly?: boolean },
  key: string,
  reserved: ReadonlySet<string>,
  legacy = false,
) {
  const network = networkOf(options.network);
  if (network === Network.mainnet) throw new Error('Mainnet requires prepare, review, sign and submit.');
  const raw = normalizePrivKey(key);
  const from = await addressForKey(network, raw);
  const signingKey =
    options.privkeyFile && /^[0-9a-fA-F]{64}$/.test(key) ? { file: path.resolve(options.privkeyFile) } : { raw };
  const releases: BatchRelease[] = [];
  const cleanupFailure = (cleanupErrors: string[]) =>
    new BatchFailure(new Error('Deployment finished but output lock cleanup failed. ' + cleanupErrors.join(' ')), {
      network,
      cleanupErrors,
      ...batchResult(releases, options.skipped ?? 0),
    });
  const execute = async (ws: Workspace) => {
    // Resolve the entire batch and its ownership before the first broadcast.
    const selected = targets.map((t) => selection(ws, action, t, { ...options, from }, legacy));
    if (
      options.firstOnly &&
      selected.some((item) => item.action === 'upgrade' || ws.lookup(network, item.id, item.name))
    )
      throw new Error(
        'Deployment history changed after the prompt. Review it and use --type-id explicitly to upgrade.',
      );
    assertDistinctTargets(ws, selected);
    if (
      network === Network.testnet &&
      isBuiltInDevKey(raw) &&
      selected.some((item) => ws.lookup(network, item.id, item.name)?.managed)
    )
      throw new Error('Use a dedicated Testnet key for managed contracts.');
    const chain = await deploymentChain(network);
    const claims = new Set<string>();
    const imports = new Map<Selection, Awaited<ReturnType<typeof stageImport>>>();
    const checkEntry = async (item: Selection, entry: RecordEntry) => {
      await refreshEntry(ws, chain, entry);
      ws.save();
      if (legacy && entry.managed && !ws.summary(entry).usable) throw managedDirectoryError(ws, entry, options.typeId);
      assertCurrent(entry, chain, !item.typeId);
      const current = latest(entry);
      if (current) ws.migrationFor(entry, current.receipt);
      return current?.lock;
    };
    const checkOwner = (
      item: Selection,
      entry: RecordEntry | undefined,
      owner?: RecordEntry['versions'][number]['lock'],
    ) => {
      const requireOwner = item.receipt || (legacy && entry?.managed);
      if (requireOwner && !owner)
        throw new Error(
          'No active deployment for ' + item.id + '. Run offckb contract import with the matching receipt first.',
        );
      if (requireOwner && owner && new ccc.Address(rpc.scriptTo(owner), 'ckt').toString() !== from)
        throw new Error('The selected account does not control ' + item.name);
    };
    for (const item of selected) {
      const entry = ws.lookup(network, item.id, item.name);
      let owner;
      if (entry) {
        owner = await checkEntry(item, entry);
      } else {
        const prior = item.receipt ?? findReceipt('inspect', item.name, { network, output: ws.root });
        if (prior) {
          const staged = await stageImport(
            ws,
            chain,
            item.id,
            prior,
            { txHash: prior.tx_hash, index: prior.index },
            item.file,
            item.name,
            !legacy,
            !item.typeId,
          );
          owner = staged.version.lock;
          claimReceipt(claims, staged.version.receipt);
          imports.set(item, staged);
        }
      }
      checkOwner(item, entry, owner);
      ws.preflightExport(network, item.name, (!entry || !latest(entry)) && !imports.has(item));
    }

    for (const item of selected) {
      const progress: SubmissionProgress = {};
      let predecessor: RecordEntry | undefined;
      let unchanged: UnchangedPublication | undefined;
      try {
        // A managed output may have been spent while an earlier item was confirming.
        const existing = ws.lookup(network, item.id, item.name);
        if (legacy && existing?.managed) checkOwner(item, existing, await checkEntry(item, existing));
        const result = await withDeployTool(
          reserved,
          async (tool) => {
            if (existing?.managed && item.receipt) predecessor = existing;
            const plan = await prepareContract(tool, item);
            if (plan.status === 'unchanged') {
              // Rebinding has its own journal recovery, with no further validation.
              predecessor = undefined;
              return { id: item.id, status: plan.status, txHash: plan.previous?.outPoint.tx_hash };
            }
            logger.info(
              `Prepared ${plan.name} on ${network} · ${formatShannonsInCkb(BigInt(plan.outputCapacity))} · fee ${plan.fee} shannons`,
            );
            const signature = await signPlan(tool, plan, signingKey);
            return { plan, signature };
          },
          chain,
        );
        // Adopt only the item that finished preparation and any required signing.
        // Failed and unattempted siblings keep their original legacy records.
        if (!result.plan) unchanged = { generation: ws.journal.generation, release: result };
        const adopted = imports.get(item)?.commit();
        if (!result.plan) {
          const entry = adopted ?? ws.lookup(network, item.id, item.name)!;
          if (entry.file !== item.file || (!legacy && !entry.managed)) {
            if (!legacy) entry.managed = true;
            ws.rebind(entry, item.file);
          }
          releases.push(result);
          reportDeployment(ws.summary(entry), ws.root, result.status);
          continue;
        }
        const managed = !legacy || !!ws.lookup(network, item.id, item.name)?.managed;
        const release = await publish(ws, chain, result.plan, result.signature, managed, false, progress);
        releases.push(release);
        reportDeployment(release, ws.root);
      } catch (error) {
        // Preparation, signing and final submission validation all re-read
        // the predecessor. Never reconcile over a new or persisted intent.
        if (predecessor && !progress.status && !predecessor.pending) {
          try {
            const receipt = latest(predecessor)?.receipt;
            if (
              error instanceof UnavailableCell &&
              receipt &&
              error.point.txHash === receipt.tx_hash &&
              Number(error.point.index) === receipt.index
            ) {
              // Withdraw known stale dependencies before any further RPC can fail.
              withdrawForRevalidation(ws, predecessor);
            }
            await refreshEntry(ws, chain, predecessor);
            ws.save();
          } catch (reconcileError) {
            logger.warn('Could not refresh ' + item.id + ' after validation failed: ' + String(reconcileError));
          }
        }
        if (!legacy) throw error;
        const remaining = selected.length - releases.length - 1;
        const adopted = reconcileBatchFailure(ws.root, network, releases, item, progress, unchanged);
        throw new BatchFailure(error, {
          network,
          stoppedAt: item.id,
          ...(progress.published || adopted ? { cleanupErrors: [(error as Error).message] } : {}),
          ...batchResult(releases, options.skipped ?? 0, progress.status || adopted ? 0 : 1, remaining),
        });
      }
    }
    return { network, releases };
  };
  return withOutputLock(options.output ?? 'deployment', execute, cleanupFailure);
}

export function reportDeployment(release: ReturnType<Workspace['summary']>, output: string, status = release.status) {
  const { id, network, exportKey, txHash, lastConfirmed } = release;
  if (!release.usable || !lastConfirmed) {
    const confirmed = release.status === 'confirmed' || release.reason === 'cell_spent';
    const receipt =
      confirmed && lastConfirmed && lastConfirmed.tx_hash === txHash
        ? `Confirmed ${id} ${txHash}`
        : `${id} ${status} ${txHash}`;
    logger.warn(
      `${receipt}. Dependency unavailable (${release.reason ?? release.status}). ${statusHint(network, output)}`,
    );
    return;
  }
  logger.info(`${id} ${status} ${txHash}`);
  logger.info([
    lastConfirmed.type_id ? `  Type ID: ${lastConfirmed.type_id}` : `  Data hash: ${lastConfirmed.data_hash}`,
    `  CCC: ${path.join(output, 'scripts.json')} → scripts.${network}[${JSON.stringify(exportKey)}]`,
  ]);
}
