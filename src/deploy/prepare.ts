import fs from 'node:fs';
import path from 'node:path';
import toml from '@iarna/toml';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as rpc } from '@ckb-ccc/core/advanced';
import { approvalDigest, ownerAddress, safeName } from './identity';
import { networkOf } from './chain';
import { TYPE_ID_SCRIPT } from '../scripts/const';
import { Network } from '../type/base';
import { defaultArtifactSkipReason, MAX_DEPLOY_ARTIFACT_BYTES } from './artifacts';
import { computeMinCellCapacityShannons } from './capacity';
import { deploymentArtifactPath } from './toml';
import { DeployTool } from './ckb-cli';
import { getMigrationFolderPath, MigrationJson, migrationTimestamp } from './migration';
import { FEE_RATE, readLiveCell, verifyPrepared } from './verify-prepared';

export interface PrepareOptions {
  network?: string;
  typeId?: boolean;
  output?: string;
  migration?: string;
  plan?: string;
  id?: string;
  from?: string;
}

export type ReceiptIdentity = Pick<Receipt, 'name' | 'tx_hash' | 'index' | 'data_hash' | 'type_id'>;

export function sameReceipt(a: ReceiptIdentity, b: ReceiptIdentity) {
  return (
    a.name === b.name &&
    a.tx_hash === b.tx_hash &&
    a.index === b.index &&
    a.data_hash === b.data_hash &&
    (a.type_id ?? null) === (b.type_id ?? null)
  );
}

export function readReceipt(file: string) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Expected a single migration JSON file');
  const data: MigrationJson = JSON.parse(fs.readFileSync(file, 'utf8'));
  const receipt = data?.cell_recipes?.[0];
  const validCapacity = (value: unknown) =>
    value == null ||
    (typeof value === 'string' && /^[0-9]{1,20}$/.test(value) && BigInt(value) < BigInt(1) << BigInt(64));
  const isHash = (value: unknown) => typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value);
  if (
    !Array.isArray(data?.cell_recipes) ||
    data.cell_recipes.length !== 1 ||
    !Array.isArray(data.dep_group_recipes) ||
    data.dep_group_recipes.length ||
    !receipt ||
    typeof receipt.name !== 'string' ||
    !receipt.name ||
    !isHash(receipt.tx_hash) ||
    !Number.isInteger(receipt.index) ||
    receipt.index < 0 ||
    receipt.index > 0xffffffff ||
    !Number.isSafeInteger(receipt.occupied_capacity) ||
    receipt.occupied_capacity < 0 ||
    !validCapacity(receipt.min_cell_capacity) ||
    !validCapacity(receipt.cell_capacity) ||
    !isHash(receipt.data_hash) ||
    (receipt.type_id != null && !isHash(receipt.type_id))
  )
    throw new Error('Expected a single code Cell in the migration');
  safeName(receipt.name);
  // Legacy serializers encode a plain Cell with either null or no type_id.
  if (receipt.type_id == null) delete receipt.type_id;
  return receipt;
}

export class AmbiguousHistoryError extends Error {}

export function findReceipt(action: string, name: string, options: PrepareOptions) {
  if (options.migration) {
    if (action !== 'upgrade') throw new Error('--migration requires prepare upgrade');
    return readReceipt(options.migration);
  }
  const folder = getMigrationFolderPath(options.output ?? 'deployment', safeName(name), networkOf(options.network));
  const files = fs.existsSync(folder)
    ? fs
        .readdirSync(folder)
        .filter((f) => f.endsWith('.json'))
        .sort()
    : [];
  if (!files.length) {
    if (action === 'upgrade')
      throw new Error(
        'No ' +
          (options.network || 'Devnet') +
          ' Type ID migration found. Supply --migration <file> to identify the existing contract.',
      );
    return undefined;
  }
  // The old deploy command picks the last file by name. An intervening plain
  // deployment or a second Type ID can hide the contract the user meant to upgrade.
  let last: ReturnType<typeof readReceipt> | undefined;
  for (const file of files) {
    const record = readReceipt(path.join(folder, file));
    if (migrationTimestamp(file) === undefined || record.name !== name || (last && last.type_id !== record.type_id))
      throw new AmbiguousHistoryError(
        'Ambiguous deployment history. Select the intended Type ID explicitly with prepare upgrade --migration <file>.',
      );
    last = record;
  }
  if (action === 'deploy') {
    if (last?.type_id)
      throw new Error(
        'Deployment history already exists. Use prepare upgrade for an existing Type ID or choose a new name.',
      );
    if (options.typeId)
      throw new Error('A plain deployment already uses this name. Choose a new artifact name for a new Type ID.');
    return undefined;
  }
  return last;
}

export type Receipt = MigrationJson['cell_recipes'][number];
export function selectContract(
  action: string,
  artifact: string,
  options: PrepareOptions,
  source?: { name: string; receipt?: Receipt; legacy?: boolean },
) {
  const network = networkOf(options.network);
  if (action === 'deploy' && network !== Network.devnet && !options.from)
    throw new Error('Only pure Devnet has a default address. Specify --from <funding-address>.');
  if (action !== 'deploy' && action !== 'upgrade') throw new Error('Expected prepare deploy or prepare upgrade');
  const reason = defaultArtifactSkipReason(artifact);
  if (reason && !source?.legacy) throw new Error(`Cannot prepare ${artifact}: ${reason}`);
  const stat = fs.statSync(artifact);
  if (!stat.isFile() || !stat.size || stat.size > MAX_DEPLOY_ARTIFACT_BYTES)
    throw new Error('Expected a non-empty artifact of at most 500 KiB');
  const receipt = source ? source.receipt : findReceipt(action, path.basename(artifact), options);
  if (action === 'upgrade' && !receipt?.type_id) throw new Error('Upgrade requires a Type ID migration');
  const file = deploymentArtifactPath(artifact);
  if (path.isAbsolute(file)) throw new Error('Contract artifact must be on the project volume');
  const bytes = fs.readFileSync(artifact);
  if (bytes.length !== stat.size) throw new Error('Contract artifact changed during preparation');
  const name = safeName(source?.name ?? receipt?.name ?? path.basename(artifact));
  return {
    action,
    id: safeName(options.id ?? name),
    name,
    from: options.from,
    file,
    bytes,
    receipt,
    typeId: !!receipt || !!options.typeId,
  };
}

export type Selection = ReturnType<typeof selectContract>;

export async function prepareContract(
  tool: Pick<
    DeployTool,
    'network' | 'rpcUrl' | 'scripts' | 'genesisHash' | 'instanceHash' | 'identity' | 'directory' | 'generate'
  >,
  contract: Selection,
  supplied?: unknown,
) {
  const { action, name, file, bytes, receipt, typeId } = contract;
  const previous = receipt
    ? await readLiveCell(tool.rpcUrl, ccc.OutPoint.from({ txHash: receipt.tx_hash, index: receipt.index }))
    : undefined;
  if (previous) {
    const type = previous.cell.type;
    if (
      !type ||
      !type.eq({ ...TYPE_ID_SCRIPT.script, args: type.args }) ||
      type.args.length !== 66 ||
      type.hash() !== receipt!.type_id ||
      previous.dataHash !== receipt!.data_hash
    )
      throw new Error('Migration does not match the live Type ID and code data');
  }
  const owner = await ownerAddress(tool.network, contract.from, previous?.cell.lock);
  const lock = owner.script;
  const secp = tool.scripts.secp256k1_blake160_sighash_all?.script;
  if (
    !secp ||
    !secp.cellDeps[0] ||
    lock.codeHash !== secp.codeHash ||
    lock.hashType !== secp.hashType ||
    lock.args.length !== 42
  )
    throw new Error('Only the standard secp256k1 single-signature lock is supported');
  const address = owner.toString();
  const dataHash = ccc.hashCkb(bytes);
  const base = {
    schemaVersion: 1,
    network: tool.network,
    instanceHash: tool.instanceHash,
    contractId: contract.id,
    genesisHash: tool.genesisHash,
    plugin: tool.identity,
    action,
    name,
    artifact: { file, size: bytes.length, dataHash },
    fromAddress: address,
    controlLock: rpc.scriptFrom(lock),
    previous: previous
      ? { outPoint: rpc.outPointFrom(previous.point), dataHash: previous.dataHash, typeId: receipt!.type_id }
      : null,
  };
  if (previous && previous.dataHash === dataHash)
    return { ...base, status: 'unchanged' as const, transaction: null, typeId: receipt!.type_id };

  async function generate() {
    const write = (fileName: string, data: Buffer | string) =>
      fs.writeFileSync(path.join(tool.directory, fileName), data, { mode: 0o600, flag: 'wx' });
    write('artifact', bytes);
    write(
      'deployment.toml',
      toml.stringify({
        cells: [{ name, enable_type_id: typeId, location: { file: 'artifact' } }],
        lock: rpc.scriptFrom(lock),
      }),
    );
    fs.mkdirSync(path.join(tool.directory, 'migrations'), { mode: 0o700 });
    if (previous && receipt) {
      // OffCKB's legacy occupied_capacity counts data only. The upstream recipe
      // includes the entire Cell. Stage only the checked record, with no siblings.
      const minimum = computeMinCellCapacityShannons(lock, previous.cell.type, BigInt(previous.size));
      if (minimum > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Code Cell is too large to represent safely');
      const cell = {
        name,
        tx_hash: receipt.tx_hash,
        index: receipt.index,
        data_hash: previous.dataHash,
        type_id: receipt.type_id,
        occupied_capacity: Number(minimum),
      };
      write('migrations/2000-01-01-000000.json', JSON.stringify({ cell_recipes: [cell], dep_group_recipes: [] }));
    }
    try {
      return await tool.generate(address, FEE_RATE);
    } catch (error) {
      if (
        tool.network !== Network.testnet ||
        !(error instanceof Error) ||
        !error.message.includes('No live cell found from address')
      )
        throw error;
      throw new Error(
        `${error.message}\nCheck spendable CKB with offckb balance ${address} --network testnet --no-udt. ` +
          'To fund a dedicated account from the Pudge faucet, see offckb deposit --help.',
      );
    }
  }
  const info = supplied ?? (await generate());
  const verified = await verifyPrepared(info, {
    rpcUrl: tool.rpcUrl,
    bytes,
    typeId,
    lock,
    previous,
    dependency: ccc.CellDep.from(secp.cellDeps[0].cellDep),
  });
  const plan = { ...base, status: 'prepared' as const, ...verified };
  return { ...plan, approvalDigest: approvalDigest(plan) };
}

export type Preview = Awaited<ReturnType<typeof prepareContract>>;
export type Plan = Extract<Preview, { status: 'prepared' }>;
