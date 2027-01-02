import { firstDeploymentMode } from '../deploy/mode';
import fs from 'node:fs';
import path from 'node:path';
import { confirm } from '@inquirer/prompts';
import { deployerAccount } from '../cfg/account';
import { logger } from '../util/logger';
import { isBuiltInDevKey } from '../util/fork-safety';
import { resolvePrivateKey } from '../util/private-key';
import { Network } from '../type/base';
import { networkOf, deploymentChain } from '../deploy/chain';
import { withDeployTool } from '../deploy/ckb-cli';
import { preview, reportDeployment, runDeployments } from '../deploy/commands';
import { deploymentArtifactPath } from '../deploy/toml';
import { formatShannonsInCkb } from '../deploy/capacity';
import { Plan, Preview, PrepareOptions, readReceipt } from '../deploy/prepare';
import { assertApproved, loadJson, signPlan, validatePlan } from '../deploy/sign';
import {
  CONFIRMATIONS,
  importVersion,
  publish,
  reconcile,
  retryRelease,
  recoverConflict,
  historicalStatus,
  statusHint,
} from '../deploy/release';
import { withOutputLock, Workspace } from '../deploy/workspace';

interface Options extends PrepareOptions {
  privkeyFile?: string;
  yes?: boolean;
  signed?: string;
  approve?: string;
  artifact?: string;
  outPoint?: string;
  conflictingTx?: string;
  ancestorApprove?: string;
}

function checkFile(file: string) {
  if (fs.existsSync(file)) throw new Error('Refusing to overwrite an existing plan or signature. Choose a new file.');
  const dir = fs.realpathSync(path.dirname(file));
  if (
    path.basename(dir).toLowerCase() === 'migrations' ||
    /^(scripts\.json|deployments(-status)?\.json|deployment\.toml|\.offckb-deploy\.lock)$/i.test(path.basename(file))
  )
    throw new Error('Keep the plan separate from deployment records and migrations.');
}

function writeFile(file: string, value: object) {
  checkFile(file);
  fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600, flush: true });
}

function describe(plan: Preview) {
  logger.info([
    `${plan.network} ${plan.action} · ${plan.name} · ${plan.status} (nothing signed or sent)`,
    `  Genesis: ${plan.genesisHash}`,
    `  Contract: ${plan.contractId}`,
    `  Tool: ckb-cli ${plan.plugin.version} (${plan.plugin.binarySha256})`,
    `  Code: ${plan.artifact.file} (${plan.artifact.size} bytes)`,
    `  Data hash: ${plan.artifact.dataHash}`,
    `  Owner and funding address: ${plan.fromAddress}`,
    `  Type ID: ${plan.typeId ?? 'none'}`,
    ...(plan.previous ? [`  Previous Cell: ${plan.previous.outPoint.tx_hash}:${plan.previous.outPoint.index}`] : []),
  ]);
  if (plan.status === 'prepared') {
    const ckb = (value: string) => formatShannonsInCkb(BigInt(value));
    logger.info([
      `  Approval digest: ${plan.approvalDigest}`,
      `  Unsigned transaction: ${plan.txHash}`,
      ...plan.inputs.map((i) => `  Input: ${i.outPoint.tx_hash}:${i.outPoint.index} (${ckb(i.capacity)})`),
      `  Standard single signature, dependency: ${JSON.stringify(plan.transaction.cell_deps)}`,
      `  Required confirmations: ${CONFIRMATIONS[plan.network]}`,
      `  Minimum / output capacity: ${ckb(plan.minimumCapacity)} / ${ckb(plan.outputCapacity)}`,
      `  Change: ${ckb(plan.changeCapacity)}`,
      `  Fee: ${ckb(plan.fee)} (${plan.fee} shannons)`,
    ]);
  }
}

export async function contractPrepare(
  action: string,
  artifact: string,
  options: Options,
  reserved: ReadonlySet<string>,
) {
  if (options.plan) checkFile(options.plan);
  const plan = await preview(action, artifact, options, reserved);
  if (options.plan) writeFile(options.plan, plan);
  describe(plan);
  if (options.plan) logger.info('Plan saved to ' + options.plan);
  logger.result({ command: 'contract.prepare', plan });
}

export async function contractQuick(action: string, artifact: string, options: Options, reserved: ReadonlySet<string>) {
  const network = networkOf(options.network);
  if (network === Network.mainnet) throw new Error('Use contract prepare, review, sign and submit for Mainnet.');
  if (network === Network.testnet && options.privkeyFile == null && !process.env.OFFCKB_PRIVATE_KEY)
    throw new Error('Supply a dedicated Testnet key via --privkey-file or OFFCKB_PRIVATE_KEY.');
  const key = resolvePrivateKey(options, network === Network.devnet ? deployerAccount.privkey : undefined);
  if (network === Network.testnet && isBuiltInDevKey(key))
    throw new Error('Use a dedicated Testnet key for contract deployment.');
  const typeId =
    action === 'deploy'
      ? await firstDeploymentMode(network, options.output ?? 'deployment', [artifact], options)
      : options.typeId;
  const deployment = { ...options, typeId, firstOnly: !!typeId && !options.typeId };
  if (network === Network.testnet) {
    if (!options.yes) {
      if (!process.stdin.isTTY || logger.isJsonMode() || process.env.CI)
        throw new Error('Testnet requires explicit --yes in non-interactive mode.');
      if (
        !(await confirm({
          message: 'Confirm Testnet ' + action + ' of ' + artifact + (typeId ? ' with Type ID?' : '?'),
          default: false,
        }))
      )
        return;
    }
  }
  const result = await runDeployments([artifact], action, deployment, key, reserved);
  logger.result({ command: 'contract.' + action, ...result });
}

export async function contractPackage(action: string, options: Options, reserved: ReadonlySet<string>) {
  const plan: Plan = loadJson(options.plan!);
  const network = networkOf(options.network);
  if (plan.network !== network) throw new Error('Plan does not match the selected network.');
  if (action !== 'review') assertApproved(plan, options.approve);
  if (action === 'submit') {
    const signature = loadJson(options.signed!);
    const release = await withOutputLock(options.output!, async (ws) =>
      publish(ws, await deploymentChain(network), plan, signature, true),
    );
    if (release.status === 'pending') {
      logger.info(
        `Submitted ${release.txHash}. Check for ${CONFIRMATIONS[network]} confirmations. ${statusHint(network, options.output!)}`,
      );
    } else reportDeployment(release, options.output!);
    logger.result({ command: 'contract.submit', network, release });
    return;
  }
  const chain = await deploymentChain(network);
  if (action === 'review') {
    const verified = await validatePlan(chain, plan);
    describe(verified);
    logger.result({ command: 'contract.review', plan: verified });
    return;
  }
  checkFile(options.signed!);
  if (!fs.statSync(options.privkeyFile!).isFile()) throw new Error('Expected a signing key file');
  const signature = await withDeployTool(
    reserved,
    (tool) => signPlan(tool, plan, { file: options.privkeyFile! }),
    chain,
  );
  writeFile(options.signed!, signature);
  logger.info('Detached signature saved to ' + options.signed! + '. Nothing sent.');
  logger.result({
    command: 'contract.sign',
    network,
    approvalDigest: signature.approvalDigest,
    signed: options.signed,
  });
}

function showOverview(
  action: 'list' | 'status',
  network: Network,
  output: string,
  records: ReturnType<Workspace['summary']>[],
  recovery?: string,
) {
  // A local journal can come from another machine. Keep control characters out of the terminal.
  const text = (value: string) => JSON.stringify(String(value)).slice(1, -1);
  const source = action === 'list' ? 'local records (not rechecked)' : 'chain status';
  const lines = [
    `${network} · ${source} · ${records.length} contract${records.length === 1 ? '' : 's'} · ${path.resolve(output)}`,
  ];
  if (!records.length && !recovery)
    lines.push('No registered contracts. Check --network and --output, or import an existing deployment.');
  for (const r of records) {
    const key = r.exportKey === r.id ? '' : ` → ${JSON.stringify(r.exportKey)}`;
    const reason = r.reason ? ` (${text(r.reason)})` : '';
    const fields = [JSON.stringify(r.id) + key, r.status + reason, r.usable ? 'usable' : 'not usable'];
    if (r.usable && r.lastConfirmed) {
      if (!r.lastConfirmed.type_id) fields.push('plain');
      else if (action === 'list') fields.push('Type ID');
    }
    if (r.outstandingReplays.length) fields.push(`outstanding replays: ${r.outstandingReplays.length}`);
    lines.push(fields.join(' · '));
    lines.push('  Management: ' + (r.managed ? 'managed' : 'directory'));
    if (r.txHash) lines.push(`  Tx: ${text(r.txHash)}`);
    if (action === 'status' && r.usable && r.lastConfirmed?.type_id)
      lines.push(`  Type ID: ${text(r.lastConfirmed.type_id)}`);
  }
  if (recovery) lines.push(recovery);
  else if (records.length) {
    lines.push(
      action === 'list'
        ? 'Run contract status with the same network and output directory to verify dependencies.'
        : 'Run contract status <id> with the same network and output directory for details and approval digests.',
    );
  }
  logger.info(lines);
}

export async function contractRecords(action: string, id: string | undefined, options: Options) {
  const network = networkOf(options.network);
  const output = options.output ?? 'deployment';
  if (action === 'history' || action === 'list') {
    const ws = new Workspace(path.resolve(output));
    const records = ws
      .entries(network)
      .filter((c) => !id || c.id === id)
      .map((c) => ({
        ...ws.summary(c),
        ...(action === 'history' ? { versions: c.versions, conflicts: c.conflicts ?? [] } : {}),
      }));
    if (id && !records.length) throw new Error('Unknown contract ID.');
    if (!logger.isJsonMode()) {
      if (action === 'list') showOverview(action, network, output, records, ws.recoveryHint(network));
      else logger.info(JSON.stringify(records, null, 2));
    }
    logger.result({ command: 'contract.' + action, network, records, splitExport: ws.splitExport });
    return;
  }
  const result = await withOutputLock(output, async (ws) => {
    const chain = await deploymentChain(network);
    if (action === 'import') {
      if (!!options.migration === !!options.outPoint)
        throw new Error('Specify either --migration or --out-point <tx-hash:index>.');
      const receipt = options.migration ? readReceipt(options.migration) : undefined;
      const match = options.outPoint?.match(/^(0x[0-9a-f]{64}):(0x[0-9a-f]+|[0-9]+)$/);
      if (!receipt && !match) throw new Error('Expected --out-point <tx-hash:index>.');
      const txHash = receipt?.tx_hash ?? match![1];
      const index = receipt?.index ?? Number(match![2]);
      if (options.artifact && !fs.statSync(options.artifact).isFile()) throw new Error('Expected an artifact file.');
      const file = options.artifact ? deploymentArtifactPath(options.artifact) : '';
      const c = await importVersion(ws, chain, id!, receipt, { txHash, index }, file);
      return [ws.summary(c)];
    }
    if (action === 'retry') return [await retryRelease(ws, chain, id!, options.approve!)];
    if (action === 'recover')
      return [await recoverConflict(ws, chain, id!, options.approve!, options.conflictingTx!, options.ancestorApprove)];
    const entries = await reconcile(ws, chain);
    // A retired first attempt is shown in the local summary for diagnostics only.
    const filtered = id
      ? entries.filter((c) => c.id === id || (c.txHash === id && (c.status === 'pending' || c.lastConfirmed)))
      : entries;
    const history = id && /^0x[0-9a-f]{64}$/.test(id) ? await historicalStatus(ws, chain, id) : [];
    if (id && !filtered.length && !history.length) throw new Error('Unknown contract ID or transaction hash.');
    return [
      ...filtered.map((r) => ({ ...r, script: r.usable ? ws.scripts[network][r.exportKey] : undefined })),
      ...history,
    ];
  });
  if (!logger.isJsonMode()) {
    if (action === 'status' && !id && result.every((r) => 'exportKey' in r))
      showOverview(action, network, output, result);
    else if (action === 'status' && id && result.length === 1 && 'exportKey' in result[0]) {
      const r = result[0];
      const lines = [
        JSON.stringify(r.id) + ' · ' + network + ' · ' + r.status + ' · ' + (r.usable ? 'usable' : 'not usable'),
        ...(r.exportKey !== r.id ? ['  Export key: ' + JSON.stringify(r.exportKey)] : []),
        ...(r.lastConfirmed ? ['  Current artifact: ' + JSON.stringify(r.artifact || '(unbound)')] : []),
        ...(r.pendingArtifact && (!r.lastConfirmed || r.pendingArtifact !== r.artifact)
          ? ['  Pending artifact: ' + JSON.stringify(r.pendingArtifact)]
          : []),
        '  Management: ' + (r.managed ? 'managed' : 'directory'),
        '  Records: ' + JSON.stringify(path.resolve(output)),
      ];
      if (r.reason) lines.push('  Reason: ' + JSON.stringify(r.reason));
      const text = (value: string) => JSON.stringify(String(value)).slice(1, -1);
      if (r.txHash) lines.push('  Tx: ' + text(r.txHash));
      if (r.approvalDigest) lines.push('  Approval digest: ' + text(r.approvalDigest));
      if (r.usable && r.lastConfirmed) {
        lines.push(
          r.lastConfirmed.type_id
            ? '  Type ID: ' + text(r.lastConfirmed.type_id)
            : '  Data hash: ' + text(r.lastConfirmed.data_hash),
          '  CCC: scripts.' + network + '[' + JSON.stringify(r.exportKey) + ']',
        );
        if (network !== Network.mainnet && r.artifact) {
          if (r.managed)
            lines.push(
              '  After rebuilding, use contract ' +
                (r.lastConfirmed.type_id ? 'upgrade' : 'deploy') +
                ' with this ID, network and output directory.',
            );
          else
            lines.push(
              '  After rebuilding, use offckb deploy --target <artifact>' +
                (r.lastConfirmed.type_id ? ' --type-id' : '') +
                ' with the same network and output directory.',
            );
          if (network === Network.testnet)
            lines.push('  Use a dedicated Testnet key. Public development keys allow anyone to spend the Cell.');
        }
      } else if (r.status === 'pending') lines.push('  Check contract status again before retrying.');
      for (const replay of r.outstandingReplays) lines.push('  Outstanding replay: ' + JSON.stringify(replay));
      logger.info(lines);
    } else logger.info(JSON.stringify(result, null, 2));
  }
  logger.result({ command: 'contract.' + action, network, records: result });
}
