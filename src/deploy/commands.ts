import fs from 'node:fs';
import path from 'node:path';
import { ccc } from '@ckb-ccc/core';
import { Network } from '../type/base';
import { logger } from '../util/logger';
import { normalizePrivKey } from '../util/validator';
import { deploymentChain, networkOf } from './chain';
import { withDeployTool } from './ckb-cli';
import { addressForKey, safeName } from './identity';
import { findReceipt, prepareContract, PrepareOptions, readReceipt, selectContract, Selection } from './prepare';
import { assertCurrent, importVersion, publish, refreshEntry } from './release';
import { deploymentArtifactPath } from './toml';
import { signPlan } from './sign';
import { latest, Workspace, withOutputLock } from './workspace';

function selection(ws: Workspace, action: string, target: string, opt: PrepareOptions, legacy = false): Selection {
  const network = networkOf(opt.network);
  const entries = ws.entries(network);
  const byId = entries.find((e) => e.id === target && !opt.id);
  const artifact = byId ? byId.file : target;
  if (!artifact) throw new Error('Specify a built artifact path and --id for this imported contract.');
  const base = safeName(path.basename(artifact));
  const file = deploymentArtifactPath(artifact);
  const explicit = opt.migration ? readReceipt(opt.migration) : undefined;
  const id = safeName(opt.id ?? byId?.id ?? explicit?.name ?? base);
  const entry = entries.find((c) => c.id === id);
  const name = entry?.exportKey ?? explicit?.name ?? base;
  ws.lookup(network, id, name);
  if (
    entries.some(
      (c) =>
        c !== entry &&
        (c.exportKey === base ||
          c.id === base ||
          c.file === file ||
          (c.file && fs.existsSync(c.file) && fs.realpathSync.native(c.file) === fs.realpathSync.native(artifact))),
    )
  )
    throw new Error('This artifact belongs to another deployment. Specify its --id.');
  if (legacy && entry?.managed)
    throw new Error('Use contract upgrade or contract deploy for managed contract ' + entry.id);
  if (entry?.pending || entry?.unavailable)
    throw new Error('Deployment is pending or unavailable. Run contract status.');
  if (explicit && action !== 'upgrade') throw new Error('--migration requires prepare upgrade');
  const known = entry && latest(entry)?.receipt;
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
  const prior = known ?? explicit ?? findReceipt('inspect', name, { network, output: ws.root });
  if (!prior && ws.scripts[network][name])
    throw new Error('Export key already exists without a matching receipt. Import it first.');
  if (legacy && opt.typeId && prior?.type_id) action = 'upgrade';
  if (legacy && opt.typeId && !prior && entries.some((c) => c.managed))
    throw new Error(
      'Unrecognized Type ID target in a managed project. Use contract deploy --type-id for a new contract.',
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
    { name, receipt: action === 'upgrade' ? prior : undefined, legacy },
  );
}

export async function preview(action: string, artifact: string, opt: PrepareOptions, reserved: ReadonlySet<string>) {
  const ws = new Workspace(path.resolve(opt.output ?? 'deployment'));
  const selected = selection(ws, action, artifact, opt);
  return withDeployTool(
    reserved,
    async (tool) => {
      assertCurrent(ws.lookup(tool.network, selected.id, selected.name), tool);
      return prepareContract(tool, selected);
    },
    networkOf(opt.network),
  );
}

export async function runDeployments(
  targets: string[],
  action: string,
  options: PrepareOptions & { privkeyFile?: string | null },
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
  return withOutputLock(options.output ?? 'deployment', async (ws) => {
    // Resolve the entire batch and its ownership before the first broadcast.
    const selected = targets.map((t) => selection(ws, action, t, { ...options, from }, legacy));
    if (new Set(selected.map((s) => s.name)).size !== selected.length) throw new Error('Duplicate deployment target');
    const chain = await deploymentChain(network);
    for (const item of selected) {
      let entry = ws.lookup(network, item.id, item.name);
      if (!entry) {
        const prior = item.receipt ?? findReceipt('inspect', item.name, { network, output: ws.root });
        if (prior)
          entry = await importVersion(
            ws,
            chain,
            item.id,
            prior,
            { txHash: prior.tx_hash, index: prior.index },
            item.file,
            item.name,
            !legacy,
          );
      }
      if (entry) {
        await refreshEntry(ws, chain, entry);
        ws.save();
        assertCurrent(entry, chain);
        if (
          item.receipt &&
          new ccc.Address(
            ccc.Script.from({
              codeHash: latest(entry)!.lock.code_hash,
              hashType: latest(entry)!.lock.hash_type,
              args: latest(entry)!.lock.args,
            }),
            'ckt',
          ).toString() !== from
        )
          throw new Error('The selected account does not control ' + item.name);
      }
    }
    const releases = [];
    for (const item of selected) {
      const result = await withDeployTool(
        reserved,
        async (tool) => {
          const plan = await prepareContract(tool, item);
          if (plan.status === 'unchanged')
            return { id: item.id, status: plan.status, txHash: plan.previous?.outPoint.tx_hash };
          logger.info(
            'Prepared ' +
              plan.name +
              ' on ' +
              network +
              ' · ' +
              plan.outputCapacity +
              ' shannons · fee ' +
              plan.fee +
              ' shannons',
          );
          const signature = await signPlan(tool, plan, signingKey);
          return { plan, signature };
        },
        chain,
      );
      const release = result.plan ? await publish(ws, chain, result.plan, result.signature, !legacy) : result;
      releases.push(release);
      logger.info(item.name + ' ' + release.status + ' ' + release.txHash);
    }
    return { network, releases };
  });
}
