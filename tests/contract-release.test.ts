import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as rpc } from '@ckb-ccc/core/advanced';
import { deployerAccount } from '../src/cfg/account';
import { Network } from '../src/type/base';
import { TESTNET_GENESIS_HASH, MAINNET_GENESIS_HASH, TYPE_ID_SCRIPT } from '../src/scripts/const';
import publicScripts from '../src/scripts/public';
import { callJsonRpc } from '../src/util/json-rpc';
import { readLiveCell } from '../src/deploy/verify-prepared';
import * as signModule from '../src/deploy/sign';
import * as prepareModule from '../src/deploy/prepare';
import * as releaseModule from '../src/deploy/release';
import * as chainModule from '../src/deploy/chain';
import * as toolModule from '../src/deploy/ckb-cli';
import * as daemon from '../src/util/daemon';
import { DeployChain, verifyPublic } from '../src/deploy/chain';
import { addressForKey, approvalDigest, ownerAddress } from '../src/deploy/identity';
import { Plan, prepareContract } from '../src/deploy/prepare';
import { assemble, assertApproved, validatePlan } from '../src/deploy/sign';
import {
  CONFIRMATIONS,
  historicalStatus,
  importVersion,
  publish,
  reconcile,
  recoverConflict,
  retryRelease,
  assertCurrent,
} from '../src/deploy/release';
import { Migration } from '../src/deploy/migration';
import { nextMigration, withOutputLock, Workspace } from '../src/deploy/workspace';
import { selectDeployArtifacts } from '../src/deploy/artifacts';
import { missingManagedBuild } from '../src/deploy/mode';
import { preview, reportDeployment, runDeployments } from '../src/deploy/commands';
import { contractRecords } from '../src/cmd/contract';
import { logger } from '../src/util/logger';

jest.mock('@inquirer/prompts', () => ({ confirm: jest.fn() }));

jest.mock('../src/util/json-rpc', () => ({ callJsonRpc: jest.fn() }));
jest.mock('../src/util/logger', () => ({
  logger: { isJsonMode: jest.fn(() => false), info: jest.fn(), warn: jest.fn(), debug: jest.fn(), result: jest.fn() },
}));
const request = jest.mocked(callJsonRpc);
const hash = (byte: string): ccc.Hex => `0x${byte.repeat(32)}`;
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(process.cwd(), 'release fixture '));
  request.mockReset();
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('public deployment controls', () => {
  it.each([Network.testnet, Network.mainnet] as const)(
    'verifies genesis, consensus, IBD and indexer on %s',
    async (network) => {
      const main = network === Network.mainnet;
      const response: Record<string, unknown> = {
        get_block_hash: main ? MAINNET_GENESIS_HASH : TESTNET_GENESIS_HASH,
        get_blockchain_info: { chain: main ? 'ckb' : 'ckb_testnet', is_initial_block_download: false },
        get_consensus: { permanent_difficulty_in_dummy: false },
        get_tip_block_number: '0x21',
        get_indexer_tip: { block_number: '0x20' },
      };
      request.mockImplementation(async (_, method) => response[method]);
      const run = () => verifyPublic(network, 'https://rpc.invalid');
      await expect(run()).resolves.toBe(response.get_block_hash);
      for (const [method, wrong] of Object.entries({
        get_block_hash: hash('ab'),
        get_consensus: { permanent_difficulty_in_dummy: true },
        get_blockchain_info: { chain: main ? 'ckb' : 'ckb_testnet', is_initial_block_download: true },
        get_indexer_tip: { block_number: '0x1' },
      })) {
        const original = response[method];
        response[method] = wrong;
        await expect(run()).rejects.toThrow('Wrong chain');
        response[method] = original;
      }
      await expect(verifyPublic(network, 'http://127.0.0.1')).rejects.toThrow('HTTPS');
    },
  );
  it.each([Network.testnet, Network.mainnet] as const)(
    'scopes empty account guidance to Testnet on %s',
    async (network) => {
      const from = await addressForKey(network, hash('17'));
      const generate = jest.fn().mockRejectedValue(new Error('No live cell found from address: ' + from));
      const genesisHash = network === Network.testnet ? TESTNET_GENESIS_HASH : MAINNET_GENESIS_HASH;
      const attempt = prepareContract(
        {
          network,
          generate,
          directory: root,
          rpcUrl: 'https://rpc.invalid',
          scripts: publicScripts[network],
          identity: { version: '2.0.0', binarySha256: 'ab'.repeat(32) },
          genesisHash,
          instanceHash: genesisHash,
        },
        {
          action: 'deploy',
          name: 'a.bc',
          id: 'a',
          from,
          bytes: Buffer.from('code'),
          file: 'a.bc',
          typeId: false,
          receipt: undefined,
        },
      );
      if (network === Network.testnet) {
        await expect(attempt).rejects.toThrow(`offckb balance ${from} --network testnet --no-udt`);
        await expect(attempt).rejects.toThrow('Pudge faucet');
      } else await expect(attempt).rejects.toThrow(new Error('No live cell found from address: ' + from));
    },
  );

  it('blocks public development accounts on Mainnet even when re-encoded with a production prefix', async () => {
    const mainAddress = await addressForKey(Network.mainnet, deployerAccount.privkey);
    await expect(ownerAddress(Network.mainnet, mainAddress)).rejects.toThrow('public accounts');
    await expect(ownerAddress(Network.mainnet, deployerAccount.address)).rejects.toThrow('prefix');
    await expect(
      runDeployments([], 'deploy', { network: 'mainnet' }, deployerAccount.privkey, new Set()),
    ).rejects.toThrow('Mainnet requires');
    expect(request).not.toHaveBeenCalled();
  });
});

// Only synthetic transactions are used. The RPC mock is also the boundary that
// checks journal durability before the first attempted broadcast.
async function fixture(
  network: Network.mainnet | Network.testnet = Network.testnet,
  typeId = true,
  source: ccc.Hex | ccc.Transaction = hash('44'),
  contractId = 'counter',
  artifact = 'dist/' + contractId + '.bc',
) {
  const main = network === Network.mainnet;
  const genesisHash = main ? MAINNET_GENESIS_HASH : TESTNET_GENESIS_HASH;
  const chain: DeployChain = {
    network,
    genesisHash,
    instanceHash: genesisHash,
    scripts: publicScripts[network],
    rpcUrl: 'https://rpc.invalid',
    verify: jest.fn().mockResolvedValue(undefined),
  };
  const key = hash('17');
  const from = await addressForKey(network, key);
  const lock = (await ownerAddress(network, from)).script;
  const dep = chain.scripts.secp256k1_blake160_sighash_all!.script.cellDeps[0].cellDep;
  const input = ccc.CellInput.from({
    previousOutput: typeof source === 'string' ? { txHash: source, index: 0 } : { txHash: source.hash(), index: 1 },
  });
  const type = typeId ? ccc.Script.from({ ...TYPE_ID_SCRIPT.script, args: ccc.hashTypeId(input, 0) }) : undefined;
  const bytes = Buffer.from('test artifact');
  const tx = ccc.Transaction.from({
    inputs: [input],
    cellDeps: [dep],
    outputs: [
      { lock, type },
      { lock, capacity: BigInt('100000000000') },
    ],
    outputsData: [ccc.hexFrom(bytes), '0x'],
    witnesses: [ccc.hexFrom(ccc.WitnessArgs.from({ lock: '0x' + '00'.repeat(65) }).toBytes())],
  });
  if (typeof source !== 'string')
    tx.outputs[1].capacity = source.outputs[1].capacity - tx.outputs[0].capacity - tx.estimateFee(1000);
  const raw = rpc.transactionFrom(tx);
  const info = {
    cell_tx: { ...raw, outputs: raw.outputs.map((o) => ({ ...o, type: o.type ?? null })) },
    cell_tx_signatures: {},
    dep_group_tx: null,
    dep_group_tx_signatures: {},
  };
  const funding = rpc.cellOutputFrom(
    ccc.CellOutput.from({ lock, capacity: tx.outputs[0].capacity + tx.outputs[1].capacity + tx.estimateFee(1000) }),
  );
  const state = {
    committed: false,
    spent: false,
    tip: CONFIRMATIONS[network],
    canonical: true,
    attempts: 0,
    failSend: false,
  };
  request.mockImplementation(async (url, method, params) => {
    expect(url).toBe(chain.rpcUrl);
    switch (method) {
      case 'get_live_cell': {
        const previous = params[0] as { tx_hash: string };
        if (previous.tx_hash === input.previousOutput.txHash)
          return { status: 'live', cell: { output: funding, data: { content: '0x', hash: hash('00') } } };
        if (state.spent) return { status: 'dead' };
        return {
          status: 'live',
          cell: { output: raw.outputs[0], data: { content: raw.outputs_data[0], hash: ccc.hashCkb(bytes) } },
        };
      }
      case 'dry_run_transaction':
        return { cycles: '0x100' };
      case 'send_transaction': {
        state.attempts++;
        const persisted = new Workspace(root);
        const entry = persisted.entries(network).find((c) => c.id === contractId)!;
        expect(entry.pending?.plan.txHash).toBe(tx.hash());
        expect(persisted.scripts[network][entry.exportKey]).toBeUndefined();
        if (state.failSend) throw new Error('simulated connection loss');
        state.committed = true;
        return tx.hash();
      }
      case 'get_transaction':
        return state.committed
          ? { transaction: raw, tx_status: { status: 'committed', block_hash: hash('ab'), block_number: '0x1' } }
          : null;
      case 'get_block_hash':
        return state.canonical ? hash('ab') : hash('cd');
      case 'get_tip_block_number':
        return '0x' + state.tip.toString(16);
      default:
        throw new Error('Unexpected RPC ' + method);
    }
  });
  const result = await prepareContract(
    {
      ...chain,
      directory: source === hash('44') ? root : fs.mkdtempSync(path.join(root, 'next-')),
      identity: { version: '2.0.0', binarySha256: 'ab'.repeat(32) },
      generate: async () => info,
    },
    {
      id: contractId,
      name: contractId + '.bc',
      action: 'deploy',
      typeId,
      file: artifact,
      bytes,
      from,
      receipt: undefined,
    },
  );
  if (result.status !== 'prepared') throw Error('Expected a plan');
  const plan: Plan = JSON.parse(JSON.stringify(result));
  const client = new ccc.ClientPublicTestnet();
  const signer = new ccc.SignerCkbPrivateKey(client, key);
  // Exercise CCC's own sighash_all calculation independently of the verifier.
  const fakeCell = ccc.Cell.from({
    outPoint: input.previousOutput,
    cellOutput: rpc.cellOutputTo(funding),
    outputData: '0x',
  });
  jest.spyOn(tx.inputs[0], 'getCell').mockResolvedValue(fakeCell);
  const message = await tx.getSignHashInfo(lock, client);
  const signature = { approvalDigest: plan.approvalDigest, signature: await signer._signMessage(message!.message) };
  return { chain, plan, signature, state, tx };
}

it.each([Network.mainnet, Network.testnet] as const)(
  'binds complete witness and live fee to approval on %s',
  async (network) => {
    const { chain, plan, signature } = await fixture(network);
    const reviewed = await validatePlan(chain, plan);
    expect(reviewed.approvalDigest).toBe(plan.approvalDigest);
    expect((await assemble(plan, signature)).witnesses[0]).not.toBe(plan.transaction.witnesses[0]);
    const edited = { ...plan, fee: '0' };
    expect(() => assertApproved(edited, plan.approvalDigest)).toThrow('digest');
    const { approvalDigest: original, ...body } = edited;
    await expect(validatePlan(chain, { ...body, approvalDigest: approvalDigest(body) })).rejects.toThrow(
      'does not match',
    );
    body.transaction.witnesses[0] = '0x';
    expect(approvalDigest(body)).not.toBe(original);
    await expect(validatePlan(chain, { ...body, approvalDigest: approvalDigest(body) })).rejects.toThrow('witness');
    expect(request.mock.calls.some((c) => c[1] === 'send_transaction')).toBe(false);
  },
);

it('does not broadcast when the signature or a non-signature field was changed', async () => {
  const { chain, plan, signature } = await fixture();
  const ws = new Workspace(root);
  await expect(publish(ws, chain, plan, { ...signature, signature: '0x' + 'ff'.repeat(65) }, true)).rejects.toThrow();
  await expect(publish(ws, chain, plan, { ...signature, other: 1 } as typeof signature, true)).rejects.toThrow(
    'detached',
  );
  expect(request.mock.calls.some((c) => c[1] === 'send_transaction')).toBe(false);
  expect(fs.existsSync(ws.file('deployments.json'))).toBe(false);
});

it('keeps unknown submissions pending, retries only the approved transaction and repairs split exports', async () => {
  const { chain, plan, signature, state } = await fixture();
  state.failSend = true;
  await expect(publish(new Workspace(root), chain, plan, signature, true)).rejects.toThrow('Deployment pending');
  const ws = new Workspace(root);
  expect((await reconcile(ws, chain))[0]).toMatchObject({ usable: false, reason: 'deployment_pending' });
  await expect(publish(ws, chain, plan, signature, true)).rejects.toThrow('pending');
  await expect(publish(ws, chain, plan, { ...signature, signature: 'other' }, true, true)).rejects.toThrow(
    'exact pending',
  );
  expect(state.attempts).toBe(1);
  state.failSend = false;
  const result = await publish(ws, chain, plan, signature, true, true);
  expect(result.usable).toBe(true);
  expect(state.attempts).toBe(2);
  fs.writeFileSync(ws.file('scripts.json'), JSON.stringify({ devnet: {}, testnet: {}, mainnet: {} }));
  const split = new Workspace(root);
  expect(split.splitExport).toBe(true);
  expect(split.summary(split.entries(chain.network)[0])).toMatchObject({ usable: false, reason: 'split_export' });
  await reconcile(split, chain);
  const restored = new Workspace(root);
  expect(restored.splitExport).toBe(false);
  expect(restored.scripts.testnet['counter.bc']?.codeHash).toBe(plan.typeId);
  expect(restored.entries(chain.network)[0].versions).toHaveLength(1);
});

it('returns the accepted Mainnet hash immediately and waits for 24 confirmations before export', async () => {
  const { chain, plan, signature, state } = await fixture(Network.mainnet);
  state.tip = 1;
  const submission = await publish(new Workspace(root), chain, plan, signature, true);
  expect(submission).toMatchObject({ txHash: plan.txHash, status: 'pending', usable: false });
  expect(request.mock.calls.some((c) => c[1] === 'get_transaction')).toBe(false);
  const ws = new Workspace(root);
  state.tip = 23;
  expect((await reconcile(ws, chain))[0].usable).toBe(false);
  expect(ws.scripts.mainnet['counter.bc']).toBeUndefined();
  state.tip = 24;
  expect((await reconcile(ws, chain))[0]).toMatchObject({ status: 'confirmed', usable: true });
  expect(ws.scripts.mainnet['counter.bc']?.codeHash).toBe(plan.typeId);
  expect(state.attempts).toBe(1);
});

it('distinguishes the local list from live status and keeps the detailed JSON result', async () => {
  const { chain, plan, state } = await pendingFixture();
  const options = { network: chain.network, output: root };
  const connect = jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
  state.committed = true;
  await contractRecords('list', undefined, options);
  expect(connect).not.toHaveBeenCalled();
  expect(logger.info).toHaveBeenLastCalledWith(
    expect.arrayContaining([
      expect.stringContaining('testnet · local records'),
      '"counter" → "counter.bc" · pending (deployment_pending) · not usable',
      '  Tx: ' + plan.txHash,
    ]),
  );
  await contractRecords('status', undefined, options);
  expect(logger.info).toHaveBeenLastCalledWith(
    expect.arrayContaining([
      expect.stringContaining('testnet · chain status'),
      '"counter" → "counter.bc" · confirmed · usable',
      '  Type ID: ' + plan.typeId,
    ]),
  );
  await contractRecords('status', 'counter', options);
  expect(logger.info).toHaveBeenLastCalledWith(expect.arrayContaining(['  CCC: scripts.testnet["counter.bc"]']));
  expect(logger.result).toHaveBeenLastCalledWith(
    expect.objectContaining({
      records: [
        expect.objectContaining({
          id: 'counter',
          managed: true,
          script: expect.objectContaining({ codeHash: plan.typeId }),
        }),
      ],
    }),
  );
  jest.mocked(logger.info).mockClear();
  jest.mocked(logger.isJsonMode).mockReturnValueOnce(true);
  await contractRecords('list', undefined, options);
  expect(logger.info).not.toHaveBeenCalled();
  expect(logger.result).toHaveBeenLastCalledWith(
    expect.objectContaining({
      command: 'contract.list',
      records: [expect.objectContaining({ usable: true, approvalDigest: plan.approvalDigest, txHash: plan.txHash })],
    }),
  );
});

it('identifies the selected network and directory for an empty local list', async () => {
  await contractRecords('list', undefined, { network: 'testnet', output: root });
  expect(logger.info).toHaveBeenLastCalledWith(
    expect.arrayContaining([
      expect.stringContaining('testnet · local records (not rechecked) · 0 contracts · ' + root),
      expect.stringContaining('Check --network and --output'),
    ]),
  );
});

it.each(['split_export', 'journal_behind', 'journal_diverged'])(
  'shows %s guidance for an empty local inventory without modifying the workspace',
  async (reason) => {
    const ws = new Workspace(root);
    if (reason === 'split_export') {
      ws.journal.unverified = { testnet: {} };
      fs.writeFileSync(ws.file('deployments.json'), JSON.stringify(ws.journal));
    } else {
      fs.writeFileSync(
        ws.file('deployments-status.json'),
        JSON.stringify({
          generation: reason === 'journal_behind' ? 1 : 0,
          journalSha256: 'ab'.repeat(32),
        }),
      );
    }
    const before = fs.readdirSync(root);
    await contractRecords('list', undefined, { network: 'testnet', output: root });
    const lines = jest.mocked(logger.info).mock.calls.at(-1)![0];
    expect(lines).toEqual(expect.arrayContaining([expect.stringContaining(reason)]));
    expect(lines).toEqual(
      expect.arrayContaining([
        expect.stringContaining(
          reason === 'split_export' ? 'contract status --network testnet' : 'restore the matching deployments.json',
        ),
      ]),
    );
    expect(lines).not.toEqual(expect.arrayContaining([expect.stringContaining('import')]));
    expect(fs.readdirSync(root)).toEqual(before);
  },
);

it.each([true, false])(
  'guides directory users to the matching managed command before RPC (Type ID %s)',
  async (typeId) => {
    const { chain, plan, state, signature } = await fixture(Network.testnet, typeId);
    await publish(new Workspace(root), chain, plan, signature, true);
    const options = { network: chain.network, output: root, typeId: true };
    request.mockClear();
    const run = (name: string) => runDeployments([name], 'deploy', options, hash('17'), new Set(), true);
    const dir = path.join(root, 'dist');
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, 'counter.bc'), 'test artifact');
    const { selected } = selectDeployArtifacts(dir);
    expect(selected).toEqual([path.join(dir, 'counter.bc')]);
    const hint = 'managed contract counter from directory runs. Use offckb contract ' + (typeId ? 'upgrade' : 'deploy');
    // The export key matches, but this build is outside the recorded dist directory.
    await expect(run(selected[0])).rejects.toThrow(hint + ' <artifact> --id <id>');
    // The recorded path is eligible, but the artifact is missing from this fixture.
    await expect(run(plan.artifact.file)).rejects.toThrow(typeId ? /unreadable entry/ : /plain deployment/);
    await expect(run('counter')).rejects.toThrow(hint);
    await expect(run('new.bc')).rejects.toThrow('offckb contract deploy <artifact> --type-id');
    await expect(run('new.bc')).rejects.toThrow('contract upgrade <artifact> --id <id>');
    expect(request).not.toHaveBeenCalled();
    expect(state.attempts).toBe(1);
  },
);

it.each(['dist/renamed.bc', undefined])('avoids an ID shortcut when the stored binding is %s', async (binding) => {
  const { chain, ws, state } = await pendingFixture();
  state.committed = true;
  await reconcile(ws, chain);
  ws.entries(chain.network)[0].file = binding;
  ws.save();
  request.mockClear();
  await expect(
    runDeployments(
      ['dist/counter.bc'],
      'deploy',
      { network: chain.network, output: root },
      hash('17'),
      new Set(),
      true,
    ),
  ).rejects.toThrow('contract upgrade <artifact> --id <id>');
  await expect(
    runDeployments(
      ['dist/new.bc'],
      'deploy',
      { network: chain.network, output: root, typeId: true },
      hash('17'),
      new Set(),
      true,
    ),
  ).rejects.toThrow('contract upgrade <artifact> --id <id>');
  expect(request).not.toHaveBeenCalled();
});

it('keeps the selected .bc path explicit for a hard link to extensionless bytecode', async () => {
  const { chain, ws, state } = await pendingFixture();
  state.committed = true;
  await reconcile(ws, chain);
  const stored = path.join(root, 'bytecode');
  const file = path.join(root, 'counter.bc');
  fs.writeFileSync(stored, 'bytecode');
  fs.linkSync(stored, file);
  ws.entries(chain.network)[0].file = path.relative(process.cwd(), stored).split(path.sep).join('/');
  ws.save();
  request.mockClear();
  await expect(
    runDeployments([file], 'deploy', { network: chain.network, output: root }, hash('17'), new Set(), true),
  ).rejects.toThrow('contract upgrade <artifact> --id <id>');
  expect(request).not.toHaveBeenCalled();
});

it('rejects a scanned file bound to another managed ID after a rename before RPC', async () => {
  const { chain, ws, state } = await pendingFixture();
  state.committed = true;
  await reconcile(ws, chain);
  const file = path.join(root, 'counter.bc');
  fs.writeFileSync(file, 'renamed artifact');
  const other = structuredClone(ws.entries(chain.network)[0]);
  other.id = 'other';
  other.exportKey = 'other.bc';
  other.file = path.relative(process.cwd(), file).split(path.sep).join('/');
  ws.journal.contracts.push(other);
  ws.save();
  request.mockClear();
  await expect(
    runDeployments([file], 'deploy', { network: chain.network, output: root }, hash('17'), new Set(), true),
  ).rejects.toThrow(
    /This artifact belongs to another deployment \(other\).*--exclude.*contract upgrade <artifact> --id "other"/,
  );
  expect(request).not.toHaveBeenCalled();
});

it.each([true, false])('guides directory users with pending and spent records (Type ID %s)', async (typeId) => {
  const { chain, ws, state } = await pendingFixture(typeId);
  const file = path.join(root, 'counter.bc');
  fs.writeFileSync(file, 'test artifact');
  const run = () =>
    runDeployments([file], 'deploy', { network: chain.network, output: root }, hash('17'), new Set(), true);
  request.mockClear();
  await expect(run()).rejects.toThrow('offckb contract status');
  expect(request).not.toHaveBeenCalled();
  state.spent = state.committed = true;
  expect((await reconcile(ws, chain))[0].reason).toBe('cell_spent');
  request.mockClear();
  await expect(run()).rejects.toThrow(typeId ? 'offckb contract status' : 'offckb contract deploy');
  expect(request).not.toHaveBeenCalled();
});

it('reports the receipt at warning level only after the transaction confirms', async () => {
  const { chain, plan, ws, state } = await pendingFixture();
  const [pending] = await reconcile(ws, chain);
  reportDeployment(pending, root);
  expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining(`counter pending ${plan.txHash}.`));
  state.committed = state.spent = true;
  const [spent] = await reconcile(ws, chain);
  const output = path.join(root, 'release $USER $(date)');
  reportDeployment(spent, output);
  expect(logger.warn).toHaveBeenLastCalledWith(
    `Confirmed counter ${plan.txHash}. Dependency unavailable (cell_spent). Run offckb contract status --network testnet --output <directory>.\nOutput directory: ${output}`,
  );
});

it('keeps confirmed history but withdraws a reorganized or spent dependency', async () => {
  const { chain, plan, signature, state } = await fixture();
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  state.canonical = false;
  expect((await reconcile(ws, chain))[0].reason).toBe('reorg_rollback');
  expect(ws.scripts.testnet['counter.bc']).toBeUndefined();
  state.canonical = true;
  state.tip = 1;
  expect((await reconcile(ws, chain))[0].usable).toBe(false);
  state.tip = 2;
  expect((await reconcile(ws, chain))[0].usable).toBe(true);
  state.spent = true;
  expect((await reconcile(ws, chain))[0].reason).toBe('cell_spent');
  expect(ws.entries(chain.network)[0].versions).toHaveLength(1);
});

it('reserves an import key atomically and rejects batch conflicts before any RPC', async () => {
  const { chain, plan, state } = await fixture();
  state.committed = true;
  const point = { txHash: plan.txHash, index: 0 };
  await withOutputLock(root, async (ws) => {
    await importVersion(ws, chain, 'counter', undefined, point, 'dist/counter.bc', 'counter.bc');
    await expect(withOutputLock(root, async () => {})).rejects.toThrow('Another deployment');
    await expect(importVersion(ws, chain, 'other', undefined, point, 'new.bc', 'counter.bc')).rejects.toThrow(
      'export key',
    );
  });
  const files = ['b.bc', 'counter.bc'].map((f) => path.join(root, f));
  files.forEach((f) => fs.writeFileSync(f, 'test bytes'));
  request.mockClear();
  await expect(
    runDeployments(files, 'deploy', { network: chain.network, output: root }, hash('17'), new Set(), true),
  ).rejects.toThrow(/belongs|managed/);
  expect(request).not.toHaveBeenCalled();
  expect(state.attempts).toBe(0);
});

it('withdraws a split export before the first connection attempt even when initialization fails', async () => {
  const { chain, plan, signature } = await fixture();
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const stale = ['scripts.json', 'deployments-status.json'].map((f) => [f, fs.readFileSync(ws.file(f), 'utf8')]);
  ws.entries(chain.network)[0].unavailable = 'reorg_rollback';
  ws.save();
  for (const [f, body] of stale) fs.writeFileSync(ws.file(f), body);
  jest.spyOn(chainModule, 'deploymentChain').mockRejectedValue(new Error('connection unavailable'));
  await expect(contractRecords('status', undefined, { network: chain.network, output: root })).rejects.toThrow(
    'connection unavailable',
  );
  expect(JSON.parse(fs.readFileSync(ws.file('scripts.json'), 'utf8')).testnet).toEqual({});
  const status = JSON.parse(fs.readFileSync(ws.file('deployments-status.json'), 'utf8'));
  expect(status.contracts[0]).toMatchObject({ usable: false, reason: 'split_export' });
  expect(status.unverifiedNetworks).toEqual([chain.network]);
});

it.each(['hard link', 'symlink'])(
  'rejects a batch artifact %s before opening the network or deploying',
  async (kind) => {
    if (kind === 'symlink' && process.platform === 'win32') return;
    const original = path.join(root, 'alpha.bc'),
      alias = path.join(root, 'beta.bc');
    fs.writeFileSync(original, 'abc');
    if (kind === 'symlink') fs.symlinkSync(original, alias);
    else fs.linkSync(original, alias);
    const init = jest.spyOn(chainModule, 'deploymentChain').mockRejectedValue(new Error('unexpected RPC'));
    await expect(
      runDeployments(
        [original, alias],
        'deploy',
        { network: Network.testnet, output: root },
        hash('17'),
        new Set(),
        true,
      ),
    ).rejects.toThrow('Duplicate deployment artifact');
    expect(init).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(root, 'deployments.json'))).toBe(false);
  },
);

it('does not let an imported id hide a legacy key or duplicate its live outpoint', async () => {
  const { chain, plan, state } = await fixture();
  state.committed = true;
  const ws = new Workspace(root);
  const point = { txHash: plan.txHash, index: 0 };
  ws.scripts.testnet['legacy.bc'] = {
    codeHash: plan.typeId as ccc.Hex,
    hashType: 'type',
    cellDeps: [{ cellDep: { outPoint: point as { txHash: ccc.Hex; index: number }, depType: 'code' } }],
  };
  await expect(importVersion(ws, chain, 'legacy.bc', undefined, point, '', 'other')).rejects.toThrow(
    'legacy export key',
  );
  await expect(importVersion(ws, chain, 'duplicate', undefined, point, '')).rejects.toThrow('original migration');
  expect(ws.journal.contracts).toHaveLength(0);
});

it('does not overwrite a migration after a clock rollback', () => {
  fs.writeFileSync(path.join(root, '2099-01-01-235959.json'), '{}');
  expect(nextMigration(root)).toBe('2099-01-02-000000.json');
});

async function pendingFixture(typeId = true) {
  const f = await fixture(Network.testnet, typeId);
  f.state.failSend = true;
  await expect(publish(new Workspace(root), f.chain, f.plan, f.signature, true)).rejects.toThrow('Deployment pending');
  f.state.failSend = false;
  return { ...f, ws: new Workspace(root) };
}

function txResponse(tx: ccc.Transaction) {
  return {
    transaction: rpc.transactionFrom(tx),
    tx_status: { status: 'committed', block_hash: hash('ab'), block_number: '0x1' },
  };
}

it.each([false, true])(
  'reserves pending outputs during import and checks ownership at promotion (type ID %s)',
  async (typeId) => {
    const { chain, plan, ws, state, tx } = await pendingFixture(typeId);
    state.committed = true;
    await expect(importVersion(ws, chain, 'other', undefined, { txHash: plan.txHash, index: 0 }, '')).rejects.toThrow(
      'already tracked',
    );
    if (typeId) {
      const successor = tx.clone();
      successor.outputs[1].capacity -= BigInt(1);
      request.mockResolvedValueOnce(txResponse(successor));
      await expect(
        importVersion(ws, chain, 'other', undefined, { txHash: successor.hash(), index: 0 }, ''),
      ).rejects.toThrow('already tracked');
    }
    const original = ws.entries(chain.network)[0];
    ws.journal.contracts.push({ ...original, id: 'other', exportKey: 'other' });
    await expect(reconcile(ws, chain)).rejects.toThrow('already tracked');
    expect(original.pending).toBeDefined();
    expect(new Workspace(root).scripts.testnet).toEqual({});
  },
);

it('persists a verified withdrawal even when a later status RPC fails', async () => {
  const { chain, plan, signature, state } = await fixture();
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const entry = ws.entries(chain.network)[0];
  const second = structuredClone(entry);
  second.id = second.exportKey = 'second';
  second.versions[0].receipt.tx_hash = hash('55');
  second.versions[0].receipt.name = 'second';
  second.versions[0].receipt.type_id = hash('99');
  ws.journal.contracts.push(second);
  ws.save();
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (url, method, params) => {
    if (method === 'get_transaction' && params[0] === hash('55')) throw new Error('offline');
    return normal(url, method, params);
  });
  state.spent = true;
  await expect(reconcile(ws, chain)).rejects.toThrow('offline');
  const disk = new Workspace(root);
  expect(disk.entries(chain.network)[0].unavailable).toBe('cell_spent');
  expect(disk.scripts.testnet['counter.bc']).toBeUndefined();
  expect(disk.scripts.testnet.second).toBeDefined();
  expect(disk.splitExport).toBe(false);
});

it('treats a disappeared header as a rollback but rejects malformed fallback headers', async () => {
  const { chain, plan, signature, tx } = await fixture();
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const response = txResponse(tx);
  const missingNumber = { ...response, tx_status: { ...response.tx_status, block_number: undefined } };
  request.mockResolvedValueOnce(missingNumber).mockResolvedValueOnce(null);
  expect((await reconcile(ws, chain))[0]).toMatchObject({ usable: false, reason: 'reorg_rollback' });
  expect(new Workspace(root).scripts.testnet).toEqual({});
  request.mockResolvedValueOnce(missingNumber).mockResolvedValueOnce({});
  await expect(reconcile(ws, chain)).rejects.toThrow('confirmation height');
});

it.each(['no files', 'two upgrades', 'missing predecessor', 'wrong intermediate Type ID', 'wrong latest receipt'])(
  'archives spent code and checks external Type ID upgrades on import (%s)',
  async (mode) => {
    const { chain, ws, state, plan, tx } = await pendingFixture();
    state.committed = true;
    state.spent = true;
    expect((await reconcile(ws, chain))[0]).toMatchObject({
      status: 'unavailable',
      reason: 'cell_spent',
      lastConfirmed: { tx_hash: plan.txHash },
    });
    const disk = new Workspace(root);
    expect(disk.entries(chain.network)[0].pending).toBeUndefined();
    expect(disk.scripts.testnet).toEqual({});
    const middle = tx.clone();
    middle.inputs[0].previousOutput.txHash = tx.hash();
    const next = tx.clone();
    next.inputs[0].previousOutput.txHash = mode === 'no files' ? tx.hash() : middle.hash();
    const normal = request.getMockImplementation()!;
    request.mockImplementation(async (url, method, params) => {
      if (method === 'get_transaction' && params[0] === next.hash()) return txResponse(next);
      if (method === 'get_live_cell' && (params[0] as { tx_hash: string }).tx_hash === next.hash())
        return {
          status: 'live',
          cell: {
            output: rpc.cellOutputFrom(next.outputs[0]),
            data: { content: next.outputsData[0], hash: plan.artifact.dataHash },
          },
        };
      return normal(url, method, params);
    });
    const prior = disk.entries(chain.network)[0].versions[0];
    const dir = path.join(root, chain.network, plan.name, 'migrations');
    const intermediate = path.join(dir, '2099-01-01-000000.json');
    const newest = '2099-01-02-000000.json';
    const write = (file: string, tx_hash: string, type_id = prior.receipt.type_id) =>
      fs.writeFileSync(
        file,
        JSON.stringify({ cell_recipes: [{ ...prior.receipt, tx_hash, type_id }], dep_group_recipes: [] }),
      );
    if (mode !== 'no files') {
      if (mode === 'missing predecessor') fs.unlinkSync(path.join(dir, prior.migration));
      write(intermediate, middle.hash(), mode === 'wrong intermediate Type ID' ? hash('15') : prior.receipt.type_id);
      write(path.join(dir, newest), mode === 'wrong latest receipt' ? hash('19') : next.hash());
    }
    const adopt = () => importVersion(disk, chain, 'counter', undefined, { txHash: next.hash(), index: 0 }, '');
    if (mode.startsWith('wrong')) {
      await expect(adopt()).rejects.toThrow('Conflicting migration');
      expect(new Workspace(root).entries(chain.network)[0].versions).toHaveLength(1);
      return;
    }
    const updated = await adopt();
    if (mode !== 'no files') {
      expect(updated.versions[1].migration).toBe(newest);
      expect(JSON.parse(fs.readFileSync(intermediate, 'utf8')).cell_recipes[0].tx_hash).toBe(middle.hash());
      expect((await reconcile(new Workspace(root), chain))[0]).toMatchObject({ usable: true, txHash: next.hash() });
    }
    expect(updated.versions).toHaveLength(2);
    expect(updated.unavailable).toBeUndefined();
    expect(disk.scripts.testnet['counter.bc']?.cellDeps[0].cellDep.outPoint.txHash).toBe(next.hash());
  },
);

it('requires a sufficiently confirmed conflicting spend before releasing a blocked input', async () => {
  const { chain, ws, state, plan, tx } = await pendingFixture();
  const conflict = tx.clone();
  conflict.outputs[1].capacity -= BigInt(1);
  const unrelated = conflict.clone();
  unrelated.inputs[0].previousOutput.txHash = hash('38');
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (url, method, params) => {
    if (method === 'get_transaction' && params[0] === conflict.hash()) return txResponse(conflict);
    if (method === 'get_transaction' && params[0] === unrelated.hash()) return txResponse(unrelated);
    return normal(url, method, params);
  });
  const recover = (txHash: string) => recoverConflict(ws, chain, 'counter', plan.approvalDigest, txHash);
  await expect(recover(plan.txHash)).rejects.toThrow('distinct');
  await expect(recover(hash('ad'))).rejects.toThrow('No confirmed');
  await expect(recover(unrelated.hash())).rejects.toThrow('No confirmed');
  state.tip = 1;
  await expect(recover(conflict.hash())).rejects.toThrow('No confirmed');
  state.tip = 2;
  state.committed = true;
  await expect(recover(conflict.hash())).rejects.toThrow('still be active');
  expect(new Workspace(root).entries(chain.network)[0].pending).toBeDefined();
  state.committed = false;
  expect(await recover(conflict.hash())).toMatchObject({ usable: false, reason: 'input_conflict' });
  const disk = new Workspace(root);
  const entry = disk.entries(chain.network)[0];
  expect(entry.conflicts?.[0]).toMatchObject({ txHash: plan.txHash, conflictingTx: conflict.hash() });
  expect(entry.pending).toBeUndefined();
  expect(() => assertCurrent(entry, chain)).not.toThrow();
  expect(disk.scripts.testnet).toEqual({});
  expect(state.attempts).toBe(1);

  request.mockClear();
  for (const typeId of [true, false]) {
    const options = { network: chain.network, output: root, typeId };
    await expect(runDeployments([plan.artifact.file], 'deploy', options, hash('17'), new Set(), true)).rejects.toThrow(
      'offckb contract deploy <artifact> --id <id>' + (typeId ? ' --type-id' : '') + ' with',
    );
  }
  expect(request).not.toHaveBeenCalled();

  // Historical inclusion can change after a conflict, even with no replacement.
  jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
  for (const committed of [false, true]) {
    state.committed = committed;
    await contractRecords('status', plan.txHash, { network: chain.network, output: root });
    expect(logger.result).toHaveBeenLastCalledWith(
      expect.objectContaining({
        records: [
          expect.objectContaining({
            txHash: plan.txHash,
            status: 'historical',
            usable: false,
            inclusion: committed ? 'confirmed' : 'conflicted',
            current: expect.objectContaining({ reason: 'input_conflict', usable: false }),
          }),
        ],
      }),
    );
  }
  expect(new Workspace(root).entries(chain.network)[0].versions).toEqual([]);
});

it('replays the exact approved transaction after rollback without duplicating history', async () => {
  const { chain, plan, signature, state } = await fixture();
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  state.committed = false;
  expect((await reconcile(ws, chain))[0].reason).toBe('reorg_rollback');
  const disk = new Workspace(root);
  await expect(retryRelease(disk, chain, 'counter', 'wrong')).rejects.toThrow('digest');
  await expect(
    retryRelease(disk, { ...chain, instanceHash: hash('34') }, 'counter', plan.approvalDigest),
  ).rejects.toThrow('different chain');
  expect(state.attempts).toBe(1);
  expect((await retryRelease(disk, chain, 'counter', plan.approvalDigest)).usable).toBe(true);
  const sent = request.mock.calls.filter((c) => c[1] === 'send_transaction');
  expect(sent).toHaveLength(2);
  expect(sent[1][2]).toEqual(sent[0][2]);
  expect(new Workspace(root).entries(chain.network)[0].versions).toHaveLength(1);
  expect(fs.readFileSync(ws.file('deployments-status.json'), 'utf8')).not.toContain(signature.signature);
});

it('allows plain replacement after a verified spend and still checks chain and mode', async () => {
  const { chain, plan, state, ws } = await pendingFixture(false);
  state.spent = true;
  state.committed = true;
  await reconcile(ws, chain);
  const entry = ws.entries(chain.network)[0];
  expect(() => assertCurrent(entry, chain, true)).not.toThrow();
  expect(() => assertCurrent(entry, chain, false)).toThrow('unavailable');
  expect(() => assertCurrent(entry, { ...chain, genesisHash: hash('65') }, true)).toThrow('unavailable');
  const file = path.join(root, 'changed.bc');
  fs.writeFileSync(file, 'new code');
  const tool = jest.spyOn(toolModule, 'withDeployTool').mockRejectedValue(new Error('reached generator'));
  await expect(
    preview(
      'deploy',
      file,
      { network: chain.network, output: root, id: plan.contractId, from: plan.fromAddress },
      new Set(),
    ),
  ).rejects.toThrow('reached generator');
  expect(tool).toHaveBeenCalled();
});

it('validates approval before retry reconciliation and returns success when it confirms', async () => {
  const { chain, plan, state, ws } = await pendingFixture();
  state.committed = true;
  await expect(retryRelease(ws, chain, 'counter', 'bad')).rejects.toThrow('digest');
  expect(new Workspace(root).entries(chain.network)[0].pending).toBeDefined();
  expect(await retryRelease(ws, chain, 'counter', plan.approvalDigest)).toMatchObject({
    status: 'confirmed',
    usable: true,
  });
  expect(state.attempts).toBe(1);
});

it('refreshes TOML and current metadata on an import rebind without a duplicate version', async () => {
  const { chain, state, plan } = await fixture();
  const ws = new Workspace(root);
  const point = { txHash: plan.txHash, index: 0 };
  state.committed = true;
  await importVersion(ws, chain, 'counter', undefined, point, '');
  const toml = path.join(root, chain.network, 'counter', 'deployment.toml');
  expect(fs.existsSync(toml)).toBe(false);
  for (const file of ['dist/old.bc', 'dist/new.bc']) {
    await importVersion(ws, chain, 'counter', undefined, point, file);
    expect(fs.readFileSync(toml, 'utf8')).toContain(file);
    const disk = new Workspace(root).entries(chain.network)[0];
    expect(disk.file).toBe(file);
    expect(disk.versions).toHaveLength(1);
    expect(disk.versions[0].file).toBe(file);
  }
});

it('recovers abandoned lock markers and refuses a live concurrent claimant', async () => {
  const lock = path.join(root, '.offckb-deploy.lock');
  const marker = lock + '.reclaim';
  const owner = (pid: number) => JSON.stringify({ host: os.hostname(), pid, token: 'token-' + pid });
  const alive = jest.spyOn(daemon, 'isProcessAlive').mockImplementation((pid) => pid === process.pid);
  fs.writeFileSync(lock, owner(10000001));
  fs.writeFileSync(marker, owner(process.pid));
  await expect(withOutputLock(root, async () => {})).rejects.toThrow('Another deployment');
  fs.writeFileSync(marker, owner(10000002));
  await withOutputLock(root, async () => {
    expect(fs.existsSync(marker)).toBe(false);
    await expect(withOutputLock(root, async () => {})).rejects.toThrow('Another deployment');
  });
  fs.writeFileSync(lock, owner(10000003));
  alive.mockImplementationOnce(() => {
    fs.unlinkSync(lock);
    return false;
  });
  await withOutputLock(root, async () => expect(fs.existsSync(lock)).toBe(true));
  expect(fs.readdirSync(root)).toEqual([]);
});

it('accepts an explicit rename with a coincident basename, rejecting a shared file and a missing input', async () => {
  const { chain, ws, state, plan } = await pendingFixture();
  state.committed = true;
  await reconcile(ws, chain);
  const other = structuredClone(ws.entries(chain.network)[0]);
  other.id = other.exportKey = 'other.bc';
  other.file = path.relative(process.cwd(), path.join(root, 'other.bc')).split(path.sep).join('/');
  fs.writeFileSync(other.file, 'old');
  ws.journal.contracts.push(other);
  ws.save();
  fs.mkdirSync(path.join(root, 'new'));
  const renamed = path.join(root, 'new', 'other.bc');
  fs.writeFileSync(renamed, 'new');
  const call = (file: string) =>
    preview('upgrade', file, { id: plan.contractId, output: root, network: chain.network }, new Set());
  jest.spyOn(toolModule, 'withDeployTool').mockRejectedValue(new Error('reached generator'));
  await expect(call(renamed)).rejects.toThrow('reached generator');
  await expect(call(other.file)).rejects.toThrow('belongs');
  await expect(call(renamed + '.missing')).rejects.toThrow('unreadable');
});

it('does not persist legacy imports when the upgrade signer fails preflight', async () => {
  const { chain, state, plan } = await fixture();
  const artifact = path.join(root, 'counter.bc');
  fs.writeFileSync(artifact, 'upgrade');
  const dir = path.join(root, chain.network, 'counter.bc', 'migrations');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, '2025-01-01-000000.json'),
    JSON.stringify({
      cell_recipes: [
        {
          name: 'counter.bc',
          tx_hash: plan.txHash,
          index: 0,
          occupied_capacity: 1300000000,
          type_id: plan.typeId,
          data_hash: plan.artifact.dataHash,
        },
      ],
      dep_group_recipes: [],
    }),
  );
  state.committed = true;
  jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
  await expect(
    runDeployments([artifact], 'upgrade', { network: chain.network, output: root }, hash('23'), new Set()),
  ).rejects.toThrow('does not control');
  const tool = jest.spyOn(toolModule, 'withDeployTool').mockRejectedValue(new Error('preparation unavailable'));
  const attempt = () =>
    runDeployments([artifact], 'upgrade', { network: chain.network, output: root }, hash('17'), new Set());
  await expect(attempt()).rejects.toThrow('preparation unavailable');
  expect(fs.existsSync(path.join(root, chain.network, plan.name, 'deployment.toml'))).toBe(false);
  expect(fs.existsSync(path.join(root, 'deployments.json'))).toBe(false);
  expect(fs.existsSync(path.join(root, 'scripts.json'))).toBe(false);
  expect(state.attempts).toBe(0);
  fs.writeFileSync(artifact, 'test artifact');
  tool.mockImplementation(async (_, cb) => cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool));
  expect((await attempt()).releases[0].status).toBe('unchanged');
  expect(new Workspace(root).entries(chain.network)[0].managed).toBe(true);
});

it.each(['spent', 'pending', 'promoted'])(
  'keeps an interrupted split export quarantined after a %s first record',
  async (first) => {
    const { ws, chain, plan, tx, state } = await pendingFixture();
    state.committed = first !== 'pending';
    state.spent = first === 'spent';
    const pending = ws.entries(chain.network)[0];
    const second = { ...structuredClone(pending), id: 'second', exportKey: 'second.bc', file: 'second.bc' };
    second.pending = undefined;
    second.versions.push({
      file: second.file,
      lock: plan.controlLock,
      blockHash: hash('ab'),
      height: '0x1',
      migration: '2025-02-01-000000.json',
      receipt: {
        name: second.exportKey,
        tx_hash: hash('55'),
        index: 0,
        data_hash: plan.artifact.dataHash,
        occupied_capacity: 123,
      },
    });
    ws.journal.contracts.push(second);
    ws.save();
    const stale = {
      ...ws.scripts.testnet['second.bc'],
      cellDeps: [{ cellDep: { outPoint: { txHash: tx.hash(), index: 0 }, depType: 'code' } }],
    };
    fs.writeFileSync(ws.file('scripts.json'), JSON.stringify({ testnet: { 'counter.bc': stale } }));
    const rpcCall = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) => {
      if (m === 'get_transaction' && p[0] === hash('55')) throw Error('offline');
      return rpcCall(u, m, p);
    });
    await expect(reconcile(new Workspace(root), chain)).rejects.toThrow('offline');
    const partial = new Workspace(root);
    expect(partial.splitExport).toBe(true);
    expect(JSON.parse(fs.readFileSync(ws.file('scripts.json'), 'utf8')).testnet).toEqual({});
    expect(
      JSON.parse(fs.readFileSync(ws.file('deployments-status.json'), 'utf8')).contracts.every(
        (s: { usable: boolean }) => !s.usable,
      ),
    ).toBe(true);
    request.mockImplementation(async (u, m, p) =>
      m === 'get_transaction' && p[0] === hash('55') ? null : rpcCall(u, m, p),
    );
    await reconcile(partial, chain);
    const completed = new Workspace(root);
    expect(completed.splitExport).toBe(false);
    expect(!!completed.scripts.testnet['counter.bc']).toBe(first === 'promoted');
    expect(completed.scripts.testnet['second.bc']).toBeUndefined();
  },
);

it('preserves a legacy export across a crash publishing the repaired projection', async () => {
  const { chain, plan, state } = await fixture();
  state.committed = true;
  const ws = new Workspace(root);
  ws.scripts.testnet['legacy.bc'] = {
    codeHash: plan.typeId as ccc.Hex,
    hashType: 'type',
    cellDeps: [{ cellDep: { outPoint: { txHash: plan.txHash as ccc.Hex, index: 0 }, depType: 'code' } }],
  };
  ws.save();
  fs.unlinkSync(ws.file('deployments-status.json'));
  const rename = fs.renameSync;
  const crash = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === ws.file('scripts.json') && JSON.parse(fs.readFileSync(from, 'utf8')).testnet['legacy.bc'])
      throw Error('interrupted export');
    rename(from, to);
  });
  await expect(reconcile(new Workspace(root), chain)).rejects.toThrow('interrupted export');
  crash.mockRestore();
  const partial = new Workspace(root);
  expect(partial.repairing(chain.network)).toBe(true);
  await reconcile(partial, chain);
  expect(new Workspace(root).scripts.testnet['legacy.bc']).toEqual(ws.scripts.testnet['legacy.bc']);
});

it('prunes a restored stale legacy Type ID before promoting the live managed successor', async () => {
  const { chain, state, plan, ws, tx } = await pendingFixture();
  const old = tx.clone();
  old.outputs[1].capacity -= BigInt(1);
  const previous = old.hash();
  fs.writeFileSync(
    ws.file('scripts.json'),
    JSON.stringify({
      testnet: {
        'old.bc': {
          codeHash: plan.typeId,
          hashType: 'type',
          cellDeps: [{ cellDep: { depType: 'code', outPoint: { txHash: previous, index: 0 } } }],
        },
      },
    }),
  );
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    m === 'get_transaction' && p[0] === previous
      ? txResponse(old)
      : m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === previous
        ? { status: 'dead' }
        : normal(u, m, p),
  );
  state.committed = true;
  expect((await reconcile(new Workspace(root), chain))[0]).toMatchObject({ usable: true, txHash: plan.txHash });
  expect(Object.keys(new Workspace(root).scripts.testnet)).toEqual([plan.name]);
});

it.each([false, true])(
  'recovers an imported external successor with verified evidence (managed predecessor %s)',
  async (managed) => {
    const { chain, state, plan, tx, signature } = await fixture();
    const ws = new Workspace(root);
    if (managed) await publish(ws, chain, plan, signature, true);
    state.committed = true;
    await importVersion(ws, chain, 'counter', undefined, { txHash: plan.txHash, index: 0 }, 'dist/prior.bc', plan.name);
    const external = tx.clone();
    external.inputs[0].previousOutput.txHash = hash('54');
    external.inputs.push(ccc.CellInput.from({ previousOutput: { txHash: plan.txHash, index: 0 } }));
    const conflict = external.clone();
    conflict.inputs.pop();
    const normal = request.getMockImplementation()!;
    let rolledBack = false;
    request.mockImplementation(async (u, m, p) => {
      if (m === 'get_transaction' && p[0] === external.hash()) return rolledBack ? null : txResponse(external);
      if (m === 'get_transaction' && p[0] === conflict.hash()) return txResponse(conflict);
      if (m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === external.hash())
        return {
          status: 'live',
          cell: {
            output: rpc.cellOutputFrom(external.outputs[0]),
            data: { content: external.outputsData[0], hash: plan.artifact.dataHash },
          },
        };
      return normal(u, m, p);
    });
    state.spent = true;
    await importVersion(ws, chain, 'counter', undefined, { txHash: external.hash(), index: 0 }, 'dist/next.bc');
    const orphan = ws.entries(chain.network)[0].versions[1];
    rolledBack = true;
    expect((await reconcile(ws, chain))[0].reason).toBe('reorg_rollback');
    const disk = new Workspace(root);
    const restore = (hash: string) => recoverConflict(disk, chain, 'counter', external.hash(), hash);
    await expect(restore(hash('55'))).rejects.toThrow('different transaction');
    await expect(restore(conflict.hash())).rejects.toThrow('live predecessor');
    state.spent = false;
    const restored = await restore(conflict.hash());
    expect(restored).toMatchObject({ usable: true, txHash: plan.txHash, artifact: 'dist/prior.bc' });
    const directory = path.join(root, chain.network, plan.name);
    expect(fs.readdirSync(path.join(directory, 'migrations'))).toHaveLength(1);
    expect(fs.existsSync(path.join(directory, 'orphaned', external.hash(), orphan.migration))).toBe(true);
    expect(fs.readFileSync(path.join(directory, 'deployment.toml'), 'utf8')).toContain('dist/prior.bc');
    expect(disk.entries(chain.network)[0].conflicts?.[0].rolledBack?.receipt.tx_hash).toBe(external.hash());
    if (managed) {
      expect(fs.readFileSync(ws.file('deployments-status.json'), 'utf8')).not.toContain(signature.signature);
      expect(JSON.stringify(disk.entries(chain.network)[0].versions)).not.toContain(signature.signature);
      state.committed = false;
      await reconcile(new Workspace(root), chain);
      await expect(retryRelease(new Workspace(root), chain, 'counter', hash('01'))).rejects.toThrow();
      expect((await retryRelease(new Workspace(root), chain, 'counter', plan.approvalDigest)).usable).toBe(true);
      expect(state.attempts).toBe(2);
    }
  },
);

it('keeps a historical plain predecessor unavailable when another ID owns it', async () => {
  const { chain, state, plan, tx, signature } = await fixture(Network.testnet, false);
  const prior = tx.clone();
  prior.inputs[0].previousOutput.txHash = hash('65');
  const conflict = tx.clone();
  conflict.outputs[1].capacity -= BigInt(1);
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) => {
    if (m === 'get_transaction' && p[0] === prior.hash()) return txResponse(prior);
    if (m === 'get_transaction' && p[0] === conflict.hash()) return txResponse(conflict);
    return normal(u, m, p);
  });
  const ws = new Workspace(root);
  const point = { txHash: prior.hash(), index: 0 };
  await importVersion(ws, chain, 'counter', undefined, point, 'dist/old.bc', 'counter.bc');
  await publish(ws, chain, plan, signature, true);
  await importVersion(ws, chain, 'another', undefined, point, 'dist/other.bc');
  state.committed = false;
  await expect(recoverConflict(ws, chain, 'counter', plan.approvalDigest, conflict.hash())).rejects.toThrow('another');
  const disk = new Workspace(root);
  expect(disk.scripts.testnet['counter.bc']).toBeUndefined();
  expect(disk.scripts.testnet.another?.cellDeps[0].cellDep.outPoint.txHash).toBe(prior.hash());
  expect(disk.entries(chain.network)[0].unavailable).toBe('ownership_conflict');
  // A dormant claimant must not block the real owner's status refresh.
  state.spent = true;
  await reconcile(disk, chain);
  // The real owner may be visited first. Its claim must survive the other
  // record changing from an ownership conflict to spent and back to live.
  disk.journal.contracts.reverse();
  disk.save();
  state.spent = false;
  const statuses = await reconcile(new Workspace(root), chain);
  expect(statuses).toMatchObject([
    { id: 'another', usable: true },
    { id: 'counter', usable: false, reason: 'ownership_conflict' },
  ]);
});

it('rejects rebinds to another contract path before changing either TOML or history', async () => {
  const { chain, plan, state } = await fixture();
  state.committed = true;
  const ws = new Workspace(root);
  const point = { txHash: plan.txHash, index: 0 };
  const entry = await importVersion(ws, chain, 'counter', undefined, point, 'dist/a.bc');
  const other = structuredClone(entry);
  other.id = other.exportKey = 'other';
  other.file = 'dist/b.bc';
  ws.journal.contracts.push(other);
  ws.save();
  const toml = path.join(root, chain.network, 'counter', 'deployment.toml');
  const before = fs.readFileSync(toml);
  await expect(importVersion(ws, chain, 'counter', undefined, point, 'dist/./b.bc')).rejects.toThrow(
    'artifact belongs',
  );
  expect(fs.readFileSync(toml)).toEqual(before);
  expect(new Workspace(root).entries(chain.network).map((c) => c.file)).toEqual(['dist/a.bc', 'dist/b.bc']);
});

it('persists refreshed availability and an unchanged explicit rename without signing', async () => {
  const { chain, plan, state, ws } = await pendingFixture();
  state.committed = true;
  await reconcile(ws, chain);
  state.canonical = false;
  await reconcile(ws, chain);
  state.canonical = true;
  const file = path.join(root, 'same.bc');
  fs.writeFileSync(file, 'test artifact');
  jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
  const sign = jest.fn();
  jest
    .spyOn(toolModule, 'withDeployTool')
    .mockImplementation(async (_, cb) =>
      cb({ ...chain, sign, identity: plan.plugin } as unknown as toolModule.DeployTool),
    );
  const result = await runDeployments(
    [file],
    'upgrade',
    { network: chain.network, output: root, id: 'counter' },
    hash('17'),
    new Set(),
  );
  expect(result.releases[0].status).toBe('unchanged');
  expect(logger.info).toHaveBeenCalledWith([
    '  Type ID: ' + plan.typeId,
    `  CCC: ${path.join(root, 'scripts.json')} → scripts.testnet["counter.bc"]`,
  ]);
  const disk = new Workspace(root);
  expect(disk.scripts.testnet['counter.bc']?.codeHash).toBe(plan.typeId);
  const batch = (files: string[]) =>
    runDeployments(
      files,
      'deploy',
      { network: chain.network, output: root, typeId: true, skipped: 2 },
      hash('17'),
      new Set(),
      true,
    );
  expect((await batch([file])).releases[0]).toMatchObject({ id: 'counter', status: 'unchanged' });
  const added = path.join(root, 'added.bc');
  const later = path.join(root, 'later.bc');
  fs.writeFileSync(added, 'new');
  fs.writeFileSync(later, 'later');
  jest
    .mocked(toolModule.withDeployTool)
    .mockImplementationOnce(async (_, cb) =>
      cb({ ...chain, sign, identity: plan.plugin } as unknown as toolModule.DeployTool),
    )
    .mockRejectedValueOnce(new Error('tool unavailable'));
  await expect(batch([file, added, later])).rejects.toMatchObject({
    details: {
      stoppedAt: 'added.bc',
      counts: { unchanged: 1, failed: 1, skipped: 2, unattempted: 1 },
      releases: [{ id: 'counter', txHash: plan.txHash, status: 'unchanged' }],
    },
  });
  expect(new Workspace(root).entries(chain.network)[0].managed).toBe(true);
  expect(disk.entries(chain.network)[0].file).toMatch(/same\.bc$/);
  expect(disk.entries(chain.network)[0].versions).toHaveLength(1);
  expect(fs.readFileSync(path.join(root, chain.network, 'counter.bc', 'deployment.toml'), 'utf8')).toContain('same.bc');
  expect(sign).not.toHaveBeenCalled();
});

it('preserves a local file rebind when an approved transaction is replayed after a reorg', async () => {
  const { chain, state, plan, ws } = await pendingFixture();
  state.committed = true;
  await reconcile(ws, chain);
  await importVersion(ws, chain, 'counter', undefined, { txHash: plan.txHash, index: 0 }, 'dist/rebound.bc');
  state.committed = false;
  await reconcile(ws, chain);
  await retryRelease(new Workspace(root), chain, 'counter', plan.approvalDigest);
  const item = new Workspace(root).entries(chain.network)[0];
  expect(item.replay?.plan.artifact.file).toBe(plan.artifact.file);
  expect(item.versions[0].file).toBe('dist/rebound.bc');
  expect(item.file).toBe('dist/rebound.bc');
  expect(fs.readFileSync(path.join(root, chain.network, 'counter.bc', 'deployment.toml'), 'utf8')).toContain(
    'dist/rebound.bc',
  );
});

it('permits reviewed deployment over an explicitly verified spent plain legacy receipt', async () => {
  const { chain, state, plan, signature, tx } = await fixture(Network.mainnet, false);
  const prior = tx.clone();
  prior.inputs[0].previousOutput.txHash = hash('65');
  const point = { txHash: prior.hash(), index: 0 };
  const receipt = {
    name: plan.name,
    tx_hash: point.txHash,
    index: 0,
    data_hash: plan.artifact.dataHash,
    occupied_capacity: 10,
  };
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) => {
    if (m === 'get_transaction' && p[0] === prior.hash()) return txResponse(prior);
    return normal(u, m, p);
  });
  state.spent = true;
  const ws = new Workspace(root);
  await expect(importVersion(ws, chain, plan.contractId, undefined, point, '')).rejects.toThrow('confirmed live Cell');
  const entry = await importVersion(ws, chain, plan.contractId, receipt, point, 'dist/old.bc');
  expect(entry.unavailable).toBe('cell_spent');
  expect(ws.scripts.mainnet[plan.name]).toBeUndefined();
  await importVersion(ws, chain, plan.contractId, receipt, point, 'dist/renamed.bc');
  expect(new Workspace(root).scripts.mainnet[plan.name]).toBeUndefined();
  expect(ws.summary(entry)).toMatchObject({ usable: false, reason: 'cell_spent', artifact: 'dist/renamed.bc' });
  expect((await publish(ws, chain, plan, signature, true)).status).toBe('pending');
  expect(entry.versions).toHaveLength(1);
});

it('treats an inherited object property as an unused export key', async () => {
  const { plan, chain } = await fixture();
  const file = path.join(root, 'toString');
  fs.writeFileSync(file, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1]));
  jest.spyOn(toolModule, 'withDeployTool').mockRejectedValue(new Error('reached generator'));
  await expect(
    preview('deploy', file, { network: chain.network, output: root, from: plan.fromAddress }, new Set()),
  ).rejects.toThrow('reached generator');
});

function legacyScript(plan: Plan, txHash: ccc.Hex = plan.txHash as ccc.Hex) {
  return {
    codeHash: (plan.typeId ?? plan.artifact.dataHash) as ccc.Hex,
    hashType: plan.typeId ? ('type' as const) : ('data2' as const),
    cellDeps: [{ cellDep: { outPoint: { txHash, index: 0 }, depType: 'code' as const } }],
  };
}

it.each([Network.testnet, Network.mainnet] as const)(
  'rechecks legacy depth, liveness and canonicality across restarts on %s',
  async (network) => {
    const { chain, plan, state } = await fixture(network);
    const ws = new Workspace(root);
    const script = legacyScript(plan);
    ws.scripts[network]['legacy.bc'] = script;
    ws.save();
    fs.unlinkSync(ws.file('deployments-status.json'));
    const refresh = async () => {
      await reconcile(new Workspace(root), chain);
      return new Workspace(root).scripts[network]['legacy.bc'];
    };
    state.committed = true;
    state.tip = CONFIRMATIONS[network] - 1;
    expect(await refresh()).toBeUndefined();
    state.tip++;
    expect(await refresh()).toEqual(script);
    state.spent = true;
    expect(await refresh()).toBeUndefined();
    state.spent = false;
    state.canonical = false;
    expect(await refresh()).toBeUndefined();
    state.canonical = true;
    expect(await refresh()).toEqual(script);
    state.spent = true;
    await refresh();
    state.spent = false;
    await importVersion(
      new Workspace(root),
      chain,
      'managed',
      undefined,
      { txHash: plan.txHash, index: 0 },
      'dist/managed.bc',
    );
    expect(await refresh()).toBeUndefined();
    expect(Object.keys(new Workspace(root).scripts[network])).toEqual(['managed']);
  },
);

it('rechecks keys added while another tracked export is quarantined', async () => {
  const { chain, plan, tx, state } = await fixture(Network.testnet, false);
  state.committed = true;
  const ws = new Workspace(root);
  ws.scripts.testnet['first.bc'] = legacyScript(plan);
  ws.save();
  fs.unlinkSync(ws.file('deployments-status.json'));
  request.mockRejectedValueOnce(Error('offline'));
  await expect(reconcile(new Workspace(root), chain)).rejects.toThrow('offline');
  const next = tx.clone();
  next.inputs[0].previousOutput.txHash = hash('47');
  fs.writeFileSync(
    ws.file('scripts.json'),
    JSON.stringify({ testnet: { 'second.bc': legacyScript(plan, next.hash()) } }),
  );
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    m === 'get_transaction' && p[0] === next.hash() ? txResponse(next) : normal(u, m, p),
  );
  await reconcile(new Workspace(root), chain);
  expect(Object.keys(new Workspace(root).scripts.testnet).sort()).toEqual(['first.bc', 'second.bc']);
});

it.each(['absent', 'spent', 'interrupted'])(
  'retains the predecessor receipt and approved package after rollback (%s)',
  async (mode) => {
    const parent = await fixture(Network.testnet, false);
    const { chain } = parent;
    const ws = new Workspace(root);
    await publish(ws, chain, parent.plan, parent.signature, true);
    const parentRpc = request.getMockImplementation()!;
    const next = await fixture(Network.testnet, false, hash('67'));
    const conflict = next.tx.clone();
    conflict.outputs[1].capacity -= BigInt(1);
    const normal = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) => {
      if (m === 'get_transaction' && p[0] === conflict.hash()) return txResponse(conflict);
      if (
        (m === 'get_transaction' && p[0] === parent.tx.hash()) ||
        (m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === parent.tx.hash())
      )
        return parentRpc(u, m, p);
      return normal(u, m, p);
    });
    if (mode === 'interrupted') {
      const write = ws.writeVersion.bind(ws);
      jest.spyOn(ws, 'writeVersion').mockImplementationOnce((c, v) => {
        write(c, v);
        throw Error('crash after migration');
      });
      await expect(publish(ws, chain, next.plan, next.signature, true)).rejects.toThrow(
        'Confirmed ' + next.plan.txHash + ' but failed to save deployment records.',
      );
      expect(new Workspace(root).splitExport).toBe(true);
    } else await publish(ws, chain, next.plan, next.signature, true);
    next.state.committed = false;
    parent.state.committed = mode !== 'absent';
    parent.state.spent = mode === 'spent';
    await reconcile(new Workspace(root), chain);
    const recovered = await recoverConflict(
      new Workspace(root),
      chain,
      'counter',
      next.plan.approvalDigest,
      conflict.hash(),
    );
    expect(recovered.txHash).toBe(parent.tx.hash());
    expect(recovered.usable).toBe(mode === 'interrupted');
    const disk = new Workspace(root);
    const c = disk.entries(chain.network)[0];
    expect(c.ownershipWithdrawn).toBeFalsy();
    expect(() => disk.assertArtifact(chain.network, 'another', parent.plan.artifact.file)).toThrow('belongs');
    const migrations = ws.file(path.join(chain.network, parent.plan.name, 'migrations'));
    const files = fs.readdirSync(migrations);
    expect(files).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(path.join(migrations, files[0]), 'utf8')).cell_recipes[0].tx_hash).toBe(
      parent.tx.hash(),
    );
    const digest = c.previousReplays?.[parent.plan.approvalDigest];
    expect(digest).toMatch(/^[a-f0-9]{64}$/);
    expect(fs.readFileSync(ws.file('deployments.json'), 'utf8')).not.toContain(parent.signature.signature);
    if (mode === 'absent') {
      const file = ws.file('.offckb-recovery/' + digest + '.json');
      const data = fs.readFileSync(file);
      fs.writeFileSync(file, '{}');
      const retry = () => retryRelease(new Workspace(root), chain, 'counter', parent.plan.approvalDigest);
      await expect(retry()).rejects.toThrow('Corrupt');
      fs.writeFileSync(file, data);
      request.mockImplementation(parentRpc);
      expect((await retry()).usable).toBe(true);
      expect(parent.state.attempts).toBe(2);
    }
  },
);

it.each([false, true])(
  'releases a single-input descendant only with both approvals and a canonical parent conflict (promoted %s)',
  async (promoted) => {
    const parent = await fixture(Network.testnet, false);
    const { chain } = parent;
    const ws = new Workspace(root);
    await publish(ws, chain, parent.plan, parent.signature, true);
    const child = await fixture(Network.testnet, false, parent.tx);
    if (promoted) {
      await publish(ws, chain, child.plan, child.signature, true);
      child.state.committed = false;
      await reconcile(ws, chain);
    } else {
      child.state.failSend = true;
      await expect(publish(ws, chain, child.plan, child.signature, true)).rejects.toThrow('Deployment pending');
    }
    expect(child.plan.transaction.inputs).toHaveLength(1);
    const conflict = parent.tx.clone();
    conflict.outputs[1].capacity -= BigInt(1);
    const unrelated = conflict.clone();
    unrelated.inputs[0].previousOutput.txHash = hash('74');
    const normal = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) => {
      if (m === 'get_transaction') {
        if (p[0] === conflict.hash()) return txResponse(conflict);
        if (p[0] === unrelated.hash()) return txResponse(unrelated);
        if (p[0] === parent.tx.hash()) return parent.state.committed ? txResponse(parent.tx) : null;
      }
      return normal(u, m, p);
    });
    const recover = (ancestor?: string, evidence = conflict.hash()) =>
      recoverConflict(new Workspace(root), chain, 'counter', child.plan.approvalDigest, evidence, ancestor);
    const digest = parent.plan.approvalDigest;
    await expect(recover()).rejects.toThrow('No confirmed');
    await expect(recover('bogus')).rejects.toThrow('separately approved');
    await expect(recover(digest, unrelated.hash())).rejects.toThrow('No confirmed');
    await expect(recover(digest)).rejects.toThrow('still be active');
    parent.state.committed = false;
    child.state.committed = true;
    await expect(recover(digest)).rejects.toThrow('still be active');
    child.state.committed = false;
    child.state.tip = 1;
    await expect(recover(digest)).rejects.toThrow('No confirmed');
    child.state.tip = 2;
    expect(!!new Workspace(root).entries(chain.network)[0].pending).toBe(!promoted);
    expect((await recover(digest)).reason).toBe('reorg_rollback');
    const after = new Workspace(root).entries(chain.network)[0];
    expect(after.pending).toBeUndefined();
    if (promoted) {
      expect(after.conflicts?.[0].rolledBack?.receipt.tx_hash).toBe(child.tx.hash());
      expect(after.versions.map((v) => v.receipt.tx_hash)).toEqual([parent.tx.hash()]);
    }
    expect(after.conflicts?.[0].ancestor).toEqual({ approvalDigest: digest, txHash: parent.tx.hash() });
    expect((await recoverConflict(new Workspace(root), chain, 'counter', digest, conflict.hash())).reason).toBe(
      'input_conflict',
    );
  },
);

it.each(['parent-first', 'child-first'])(
  'recovers a child of a never-promoted parent across contract IDs (%s)',
  async (order) => {
    const parent = await pendingFixture(false);
    const { chain, ws } = parent;
    const child = await fixture(Network.testnet, false, parent.tx, 'other');
    child.state.failSend = true;
    await expect(publish(ws, chain, child.plan, child.signature, true)).rejects.toThrow('Deployment pending');
    const conflict = parent.tx.clone();
    conflict.outputs[1].capacity -= BigInt(1);
    const normal = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) =>
      m === 'get_transaction' && p[0] === conflict.hash() ? txResponse(conflict) : normal(u, m, p),
    );
    const retireParent = () =>
      recoverConflict(new Workspace(root), chain, 'counter', parent.plan.approvalDigest, conflict.hash());
    const retireChild = () =>
      recoverConflict(
        new Workspace(root),
        chain,
        'other',
        child.plan.approvalDigest,
        conflict.hash(),
        parent.plan.approvalDigest,
      );
    if (order === 'parent-first') await retireParent();
    expect((await retireChild()).reason).toBe('input_conflict');
    if (order === 'child-first') await retireParent();
    expect(new Workspace(root).entries(chain.network).every((c) => !c.pending && !c.versions.length)).toBe(true);
  },
);

it.each(['pending', 'archived', 'detached'])(
  'replays an approved parent without displacing its same-ID child (%s)',
  async (mode) => {
    const parent = await fixture(Network.testnet, false);
    const { chain, plan } = parent;
    const ws = new Workspace(root);
    await publish(ws, chain, plan, parent.signature, true);
    const parentRpc = request.getMockImplementation()!;
    const child = await fixture(Network.testnet, false, parent.tx);
    if (mode === 'archived') {
      const c = ws.entries(chain.network)[0];
      c.previousReplays = { [plan.approvalDigest]: c.replay! };
      delete c.replay;
      ws.save();
    }
    if (mode === 'detached') {
      await publish(ws, chain, child.plan, child.signature, true);
      child.state.committed = false;
    } else {
      child.state.failSend = true;
      await expect(publish(ws, chain, child.plan, child.signature, true)).rejects.toThrow('Deployment pending');
      child.state.failSend = false;
    }
    parent.state.committed = false;
    await reconcile(new Workspace(root), chain);
    await rejectsCompetingPlan(parent);
    let sends = 0;
    const childRpc = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) => {
      if (m === 'get_transaction' && p[0] === plan.txHash)
        return parent.state.committed
          ? {
              ...txResponse(parent.tx),
              tx_status: { status: 'committed', block_hash: hash('cc'), block_number: '0x5' },
            }
          : null;
      if (m === 'get_block_hash' && p[0] === '0x5') return hash('cc');
      if (m === 'get_tip_block_number') return '0x6';
      if (m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === hash('44')) return parentRpc(u, m, p);
      if (m === 'send_transaction' && rpc.transactionTo(p[0] as Plan['transaction']).hash() === plan.txHash) {
        const saved = new Workspace(root);
        const active = saved.entries(chain.network)[0];
        expect((mode === 'detached' ? active.replay : active.pending)?.plan).toEqual(child.plan);
        expect(saved.scripts.testnet[plan.name]).toBeUndefined();
        expect(p[0]).toEqual(await assemble(plan, parent.signature));
        sends++;
        parent.state.committed = true;
        return plan.txHash;
      }
      return childRpc(u, m, p);
    });
    const retry = (digest: string) => retryRelease(new Workspace(root), chain, 'counter', digest);
    await expect(retry('wrong')).rejects.toThrow('digest');
    expect(await retry(plan.approvalDigest)).toMatchObject({
      status: mode === 'detached' ? 'unavailable' : 'pending',
      txHash: child.plan.txHash,
      predecessor: { txHash: plan.txHash, status: 'submitted' },
    });
    expect(await retry(plan.approvalDigest)).toMatchObject({ usable: false, predecessor: { status: 'known' } });
    expect(sends).toBe(1);
    expect((await reconcile(new Workspace(root), chain))[0].usable).toBe(false);
    expect(await retry(child.plan.approvalDigest)).toMatchObject({ usable: true, txHash: child.plan.txHash });
    const versions = new Workspace(root).entries(chain.network)[0].versions;
    expect(versions).toHaveLength(2);
    expect(versions[0]).toMatchObject({ height: '0x5', blockHash: hash('cc') });
    expect(versions[0].inclusion).toBeUndefined();
  },
);

it.each(['detached block', 'shallow tip'])('does not promote when a live lookup races a reorg (%s)', async (mode) => {
  const { chain, state, ws } = await pendingFixture();
  state.committed = true;
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) => {
    const result = await normal(u, m, p);
    if (m === 'get_live_cell') {
      if (mode === 'detached block') state.canonical = false;
      else state.tip = 1;
    }
    return result;
  });
  expect((await reconcile(ws, chain))[0]).toMatchObject({ status: 'pending', usable: false });
  expect(new Workspace(root).scripts.testnet).toEqual({});
  request.mockImplementation(normal);
  state.tip = 2;
  state.canonical = true;
  expect((await reconcile(new Workspace(root), chain))[0].usable).toBe(true);
});

it.each(['import', 'unchanged upgrade'])(
  'repairs an interrupted binding change by %s from the journal',
  async (caller) => {
    const { chain, plan, state, ws } = await pendingFixture();
    state.committed = true;
    await reconcile(ws, chain);
    const file = path.join(root, 'moved.bc');
    fs.writeFileSync(file, 'test artifact');
    const relative = path.relative(process.cwd(), file).split(path.sep).join('/');
    const toml = path.join(root, chain.network, plan.name, 'deployment.toml');
    jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
    jest
      .spyOn(toolModule, 'withDeployTool')
      .mockImplementation(async (_, cb) => cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool));
    const rename = fs.renameSync;
    const crash = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'deployment.toml') throw new Error('interrupted binding');
      rename(from, to);
    });
    const bind =
      caller === 'import'
        ? importVersion(ws, chain, 'counter', undefined, { txHash: plan.txHash, index: 0 }, relative)
        : runDeployments(
            [file],
            'upgrade',
            { network: chain.network, output: root, id: 'counter' },
            hash('17'),
            new Set(),
          );
    await expect(bind).rejects.toThrow('interrupted binding');
    crash.mockRestore();
    const disk = new Workspace(root);
    expect(disk.splitExport).toBe(true);
    expect(disk.entries(chain.network)[0].file).toBe(relative);
    await reconcile(disk, chain);
    expect(fs.readFileSync(toml, 'utf8')).toContain(relative);
    expect(new Workspace(root).splitExport).toBe(false);
  },
);

it('reserves a temporarily withdrawn legacy name until the export recovers', async () => {
  const { chain, plan, state } = await fixture();
  const ws = new Workspace(root);
  ws.scripts.testnet['legacy.bc'] = legacyScript(plan);
  ws.save();
  await reconcile(ws, chain);
  const disk = new Workspace(root);
  const name = disk.nameKey('LEGACY.BC') === 'legacy.bc' ? 'LEGACY.BC' : 'legacy.bc';
  const file = path.join(root, name);
  fs.writeFileSync(file, 'test artifact');
  const run = () =>
    runDeployments(
      [file],
      'deploy',
      { network: chain.network, output: root, typeId: true },
      hash('17'),
      new Set(),
      true,
    );
  const tool = jest.spyOn(toolModule, 'withDeployTool');
  await expect(run()).rejects.toThrow(/withdrawn legacy export.*contract status/);
  expect(tool).not.toHaveBeenCalled();
  state.committed = true;
  await reconcile(disk, chain);
  const restored = new Workspace(root);
  expect(restored.hasWithdrawnName(chain.network, name)).toBe(false);
  expect(restored.scripts.testnet['legacy.bc']).toEqual(legacyScript(plan));
  await expect(run()).rejects.toThrow('without a matching receipt');
  expect(tool).not.toHaveBeenCalled();
});

it.each(['constructor', 'toString', '__proto__'])(
  'rechecks a withdrawn historical export named %s after a restart during quarantine',
  async (name) => {
    const { chain, state, plan } = await fixture(Network.testnet, false);
    const ws = new Workspace(root);
    ws.scripts.testnet[name] = legacyScript(plan);
    ws.save();
    await reconcile(ws, chain);
    expect(new Workspace(root).scripts.testnet[name]).toBeUndefined();
    fs.writeFileSync(
      ws.file('scripts.json'),
      JSON.stringify({ testnet: { 'lost.bc': legacyScript(plan, hash('78')) } }),
    );
    const split = new Workspace(root);
    split.quarantine();
    state.committed = true;
    const normal = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) =>
      m === 'get_transaction' && p[0] === hash('78') ? null : normal(u, m, p),
    );
    await reconcile(new Workspace(root), chain);
    const restored = new Workspace(root);
    expect(restored.scripts.testnet[name]).toEqual(legacyScript(plan));
    if (name !== 'toString') expect(() => restored.lookup(chain.network, name, name)).toThrow('Invalid contract ID');
  },
);

it('rejects invalid historical indexes and surfaces RPC errors even for a legacy reserved name', async () => {
  const { chain, plan } = await fixture(Network.testnet, false);
  const ws = new Workspace(root);
  const script = legacyScript(plan);
  ws.scripts.testnet['constructor'] = script;
  script.cellDeps[0].cellDep.outPoint.index = 0x100000000;
  await expect(reconcile(ws, chain)).rejects.toThrow('Invalid legacy output index');
  script.cellDeps[0].cellDep.outPoint.index = 0;
  request.mockRejectedValueOnce(Error('offline'));
  await expect(reconcile(ws, chain)).rejects.toThrow('offline');
});

async function rejectsCompetingPlan(parent: Awaited<ReturnType<typeof fixture>>) {
  const { approvalDigest: _, ...body } = parent.plan;
  const payload = {
    ...body,
    contractId: 'competing',
    name: 'competing.bc',
    artifact: { ...body.artifact, file: 'dist/competing.bc' },
  };
  const plan = { ...payload, approvalDigest: approvalDigest(payload) };
  const signature = { ...parent.signature, approvalDigest: plan.approvalDigest };
  await expect(publish(new Workspace(root), parent.chain, plan, signature, true)).rejects.toThrow('reserved');
}

it.each([false, true])(
  'reserves a different contract’s approved parent inputs and permits only its exact retry (archived %s)',
  async (archived) => {
    const parent = await fixture(Network.testnet, false);
    const { chain, plan } = parent;
    const ws = new Workspace(root);
    await publish(ws, chain, plan, parent.signature, true);
    const parentRpc = request.getMockImplementation()!;
    if (archived) {
      const entry = ws.entries(chain.network)[0];
      entry.previousReplays = { [plan.approvalDigest]: entry.replay! };
      delete entry.replay;
      ws.save();
    }
    const child = await fixture(Network.testnet, false, parent.tx, 'other');
    child.state.failSend = true;
    await expect(publish(ws, chain, child.plan, child.signature, true)).rejects.toThrow('Deployment pending');
    parent.state.committed = false;
    // The owner need not have been refreshed yet. The pending child's input
    // alone identifies which managed package must remain retryable.
    await rejectsCompetingPlan(parent);
    request.mockImplementation(parentRpc);
    expect((await retryRelease(new Workspace(root), chain, 'counter', plan.approvalDigest)).usable).toBe(true);
    expect(new Workspace(root).entries(chain.network)[1].pending?.plan.txHash).toBe(child.plan.txHash);
  },
);

it.each([
  ['missing hash type', { hashType: undefined }],
  ['unsupported hash type', { hashType: 'data3' }],
  ['missing type hash', { hashType: 'type', codeHash: undefined }],
  ['type hash without Type ID', { hashType: 'type' }],
  ['malformed code hash', { codeHash: '0x' }],
  ['malformed data hash', { dataHash: '' }],
] as const)('withholds malformed legacy metadata during split repair (%s)', async (_, changes) => {
  const { chain, state, plan } = await fixture(Network.testnet, false);
  const ws = new Workspace(root);
  ws.save();
  state.committed = true;
  const broken = { ...legacyScript(plan), ...changes };
  fs.writeFileSync(ws.file('scripts.json'), JSON.stringify({ testnet: { broken } }));
  await reconcile(new Workspace(root), chain);
  const disk = new Workspace(root);
  expect(disk.scripts.testnet.broken).toBeUndefined();
  expect(disk.withdrawnScripts(chain.network).broken).toEqual(JSON.parse(JSON.stringify(broken)));
  fs.writeFileSync(ws.file('scripts.json'), JSON.stringify({ testnet: { broken: legacyScript(plan) } }));
  await reconcile(new Workspace(root), chain);
  expect(new Workspace(root).scripts.testnet.broken).toEqual(legacyScript(plan));
});

it('preserves newer pending evidence and withholds scripts until the matching journal returns', async () => {
  const parent = await fixture(Network.testnet, false);
  const { chain, plan } = parent;
  const ws = new Workspace(root);
  await publish(ws, chain, plan, parent.signature, true);
  const journal = ws.file('deployments.json'),
    scripts = ws.file('scripts.json'),
    status = ws.file('deployments-status.json');
  const old = fs.readFileSync(journal),
    oldScripts = fs.readFileSync(scripts);
  const child = await fixture(Network.testnet, false, parent.tx);
  child.state.failSend = true;
  await expect(publish(ws, chain, child.plan, child.signature, true)).rejects.toThrow('Deployment pending');
  const matching = fs.readFileSync(journal),
    evidence = fs.readFileSync(status);
  const oldCopy = JSON.parse(oldScripts.toString());
  const legacy = parent.tx.clone();
  legacy.inputs[0].previousOutput.txHash = hash('ae');
  oldCopy.testnet['independent.bc'] = legacyScript(plan, legacy.hash());
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    m === 'get_transaction' && p[0] === legacy.hash() ? txResponse(legacy) : normal(u, m, p),
  );
  fs.writeFileSync(journal, old);
  fs.writeFileSync(scripts, JSON.stringify(oldCopy));
  request.mockClear();
  await expect(withOutputLock(root, (w) => reconcile(w, chain))).rejects.toThrow('journal_behind');
  await expect(reconcile(new Workspace(root), chain)).rejects.toThrow('journal_behind');
  expect(request).not.toHaveBeenCalled();
  expect(fs.readFileSync(status)).toEqual(evidence);
  expect(fs.readFileSync(journal)).toEqual(old);
  expect(JSON.parse(fs.readFileSync(scripts, 'utf8')).testnet).toEqual({});
  expect(JSON.parse(evidence.toString()).contracts[0].txHash).toBe(child.tx.hash());
  fs.writeFileSync(journal, matching);
  expect((await withOutputLock(root, (w) => reconcile(w, chain)))[0]).toMatchObject({
    status: 'pending',
    usable: false,
    txHash: child.tx.hash(),
  });
  expect(new Workspace(root).scripts.testnet['independent.bc']).toEqual(oldCopy.testnet['independent.bc']);
  expect(fs.readdirSync(ws.file('.offckb-recovery')).some((f) => f.startsWith('exports-'))).toBe(false);
  child.state.committed = true;
  expect((await reconcile(new Workspace(root), chain))[0].usable).toBe(true);
});

it('retries a historical parent for a different pending ID without changing its newer independent version', async () => {
  const first = await fixture(Network.testnet, false);
  const { chain } = first;
  const ws = new Workspace(root);
  await publish(ws, chain, first.plan, first.signature, true);
  const firstRpc = request.getMockImplementation()!;
  const child = await fixture(Network.testnet, false, first.tx, 'child');
  child.state.failSend = true;
  await expect(publish(ws, chain, child.plan, child.signature, true)).rejects.toThrow('Deployment pending');
  const next = await fixture(Network.testnet, false, hash('67'));
  await publish(ws, chain, next.plan, next.signature, true);
  first.state.committed = false;
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) => {
    if (m === 'get_transaction' && [first.tx.hash(), child.tx.hash()].includes(p[0] as ccc.Hex)) return null;
    if (m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === hash('44')) return firstRpc(u, m, p);
    if (m === 'send_transaction') {
      expect(p[0]).toEqual(await assemble(first.plan, first.signature));
      return first.tx.hash();
    }
    return normal(u, m, p);
  });
  await rejectsCompetingPlan(first);
  expect(await retryRelease(new Workspace(root), chain, 'counter', first.plan.approvalDigest)).toMatchObject({
    txHash: next.tx.hash(),
    usable: true,
    predecessor: { status: 'submitted', txHash: first.tx.hash() },
  });
  const final = new Workspace(root);
  expect(final.entries(chain.network)[1].pending?.plan.txHash).toBe(child.tx.hash());
  expect(final.scripts.testnet[first.plan.name]?.cellDeps[0].cellDep.outPoint.txHash).toBe(next.tx.hash());
  expect(final.entries(chain.network)[0].versions[0].inclusion).toBe('superseded');
  jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
  await contractRecords('status', first.tx.hash(), { network: chain.network, output: root });
  expect(logger.result).toHaveBeenCalledWith(
    expect.objectContaining({
      records: [
        expect.objectContaining({
          status: 'historical',
          txHash: first.tx.hash(),
          usable: false,
          inclusion: 'unconfirmed',
          current: expect.objectContaining({ txHash: next.tx.hash(), usable: true }),
        }),
      ],
    }),
  );
  const childConflict = child.tx.clone();
  childConflict.outputs[1].capacity -= BigInt(1);
  const parentConflict = first.tx.clone();
  parentConflict.outputs[1].capacity -= BigInt(1);
  const prior = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) => {
    if (m === 'get_transaction' && p[0] === childConflict.hash()) return txResponse(childConflict);
    if (m === 'get_transaction' && p[0] === parentConflict.hash()) return txResponse(parentConflict);
    return prior(u, m, p);
  });
  await recoverConflict(new Workspace(root), chain, 'child', child.plan.approvalDigest, childConflict.hash());
  await rejectsCompetingPlan(first);
  expect(await retryRelease(new Workspace(root), chain, 'counter', first.plan.approvalDigest)).toMatchObject({
    txHash: next.tx.hash(),
    predecessor: { status: 'submitted' },
  });
  expect(
    await recoverConflict(new Workspace(root), chain, 'counter', first.plan.approvalDigest, parentConflict.hash()),
  ).toMatchObject({
    txHash: next.tx.hash(),
    usable: true,
    predecessor: { status: 'conflicted' },
    outstandingReplays: [],
  });
  const recovered = new Workspace(root);
  expect(recovered.scripts.testnet[first.plan.name]?.cellDeps[0].cellDep.outPoint.txHash).toBe(next.tx.hash());
  expect(recovered.entries(chain.network)[0].versions[0].inclusion).toBe('conflicted');
});

it('archives a detached imported upgrade when a live competing upgrade spends the same predecessor', async () => {
  const { chain, state, tx, plan } = await fixture();
  state.committed = true;
  const ws = new Workspace(root);
  await importVersion(ws, chain, 'counter', undefined, { txHash: tx.hash(), index: 0 }, 'dist/a.bc');
  const external = tx.clone();
  external.inputs[0].previousOutput.txHash = tx.hash();
  const other = external.clone();
  other.outputs[1].capacity -= BigInt(1);
  const wrong = other.clone();
  wrong.outputs[0].lock.args = ('0x' + '12'.repeat(20)) as ccc.Hex;
  const normal = request.getMockImplementation()!;
  let detached = false;
  request.mockImplementation(async (u, m, p) => {
    for (const candidate of [external, other, wrong]) {
      if (m === 'get_transaction' && p[0] === candidate.hash())
        return detached && candidate === external ? null : txResponse(candidate);
      if (m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === candidate.hash())
        return {
          status: 'live',
          cell: {
            output: rpc.cellOutputFrom(candidate.outputs[0]),
            data: { content: candidate.outputsData[0], hash: plan.artifact.dataHash },
          },
        };
    }
    return normal(u, m, p);
  });
  state.spent = true;
  await importVersion(ws, chain, 'counter', undefined, { txHash: external.hash(), index: 0 }, 'dist/b.bc');
  detached = true;
  const recover = (conflict: ccc.Transaction) =>
    recoverConflict(new Workspace(root), chain, 'counter', external.hash(), conflict.hash());
  await expect(recover(wrong)).rejects.toThrow('same lock and Type ID');
  expect(await recover(other)).toMatchObject({ usable: false, reason: 'cell_spent', txHash: tx.hash() });
  const disk = new Workspace(root);
  expect(disk.scripts.testnet.counter).toBeUndefined();
  expect(disk.entries(chain.network)[0].conflicts?.[0].rolledBack?.receipt.tx_hash).toBe(external.hash());
  await importVersion(disk, chain, 'counter', undefined, { txHash: other.hash(), index: 0 }, 'dist/c.bc');
  expect(new Workspace(root).scripts.testnet.counter?.cellDeps[0].cellDep.outPoint.txHash).toBe(other.hash());
});

it('blocks divergent journals even when generation and scripts match', async () => {
  const { ws, chain, plan } = await pendingFixture();
  const journal = ws.file('deployments.json'),
    status = ws.file('deployments-status.json');
  const matching = fs.readFileSync(journal);
  const conflict = JSON.parse(matching.toString());
  conflict.contracts = [];
  const evidence = fs.readFileSync(status);
  fs.writeFileSync(journal, JSON.stringify(conflict, null, 2));
  request.mockClear();
  await expect(withOutputLock(root, (w) => reconcile(w, chain))).rejects.toThrow('journal_diverged');
  expect(request).not.toHaveBeenCalled();
  expect(fs.readFileSync(status)).toEqual(evidence);
  fs.writeFileSync(journal, matching);
  expect((await withOutputLock(root, (w) => reconcile(w, chain)))[0]).toMatchObject({
    status: 'pending',
    txHash: plan.txHash,
  });
});

it('retains the unique Cell claim after a rollback reveals an artifact path reassigned to another ID', async () => {
  const { chain, state, plan, tx, signature } = await fixture(Network.testnet, false);
  const prior = tx.clone(),
    another = tx.clone(),
    conflict = tx.clone();
  prior.inputs[0].previousOutput.txHash = hash('a1');
  another.inputs[0].previousOutput.txHash = hash('a2');
  conflict.outputs[1].capacity -= BigInt(1);
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) => {
    if (m === 'get_transaction') {
      for (const t of [prior, another, conflict]) if (p[0] === t.hash()) return txResponse(t);
    }
    return normal(u, m, p);
  });
  const ws = new Workspace(root);
  const point = { txHash: prior.hash(), index: 0 };
  await importVersion(ws, chain, 'counter', undefined, point, 'dist/old.bc', plan.name);
  await publish(ws, chain, plan, signature, true);
  await importVersion(ws, chain, 'other', undefined, { txHash: another.hash(), index: 0 }, 'dist/old.bc');
  state.committed = false;
  await expect(recoverConflict(ws, chain, 'counter', plan.approvalDigest, conflict.hash())).rejects.toThrow(
    'artifact belongs',
  );
  const disk = new Workspace(root);
  expect(disk.entries(chain.network)[0].unavailable).toBe('artifact_conflict');
  await expect(importVersion(disk, chain, 'duplicate', undefined, point, 'dist/duplicate.bc')).rejects.toThrow(
    'already tracked',
  );
  const rebound = await importVersion(disk, chain, 'counter', undefined, point, 'dist/free.bc');
  expect(disk.summary(rebound).usable).toBe(true);
  expect(disk.scripts.testnet.other?.cellDeps[0].cellDep.outPoint.txHash).toBe(another.hash());
});

it('clears superseded inclusion when a matching reimport verifies the same live receipt', async () => {
  const { chain, ws, plan, state } = await pendingFixture();
  state.committed = true;
  await reconcile(ws, chain);
  const entry = ws.entries(chain.network)[0];
  entry.versions[0].inclusion = 'superseded';
  ws.save();
  const disk = new Workspace(root);
  const refreshed = await importVersion(
    disk,
    chain,
    'counter',
    undefined,
    { txHash: plan.txHash, index: 0 },
    entry.file,
  );
  expect(disk.summary(refreshed)).toMatchObject({ usable: true, blockHash: hash('ab'), outstandingReplays: [] });
});

it.each(['outstanding', 'reconfirmed', 'ownership_conflict', 'parent_imported'])(
  'rechecks the exact historical child before retrying its parent (%s)',
  async (mode) => {
    const reconfirmed = mode === 'reconfirmed';
    const parent = await fixture(Network.testnet, false);
    const { chain } = parent;
    const ws = new Workspace(root);
    await publish(ws, chain, parent.plan, parent.signature, true);
    const parentRpc = request.getMockImplementation()!;
    const child = await fixture(Network.testnet, false, parent.tx, 'child');
    await publish(ws, chain, child.plan, child.signature, true);
    const laterParent = await fixture(Network.testnet, false, hash('67'));
    await publish(ws, chain, laterParent.plan, laterParent.signature, true);
    if (mode === 'parent_imported') {
      request.mockImplementation(parentRpc);
      await importVersion(
        ws,
        chain,
        'incumbent',
        undefined,
        { txHash: parent.plan.txHash, index: 0 },
        'dist/incumbent.bc',
      );
    }
    const laterChild = await fixture(Network.testnet, false, hash('68'), 'child');
    await publish(ws, chain, laterChild.plan, laterChild.signature, true);
    const [owner, dependent] = ws.entries(chain.network);
    dependent.versions[0].inclusion = 'superseded';
    if (mode === 'ownership_conflict') {
      dependent.ownershipWithdrawn = true;
      dependent.unavailable = mode;
      ws.save();
      await importVersion(
        ws,
        chain,
        'liveOwner',
        undefined,
        { txHash: laterChild.tx.hash(), index: 0 },
        'dist/live.bc',
      );
    }
    // A third ID has claimed the current parent's file, independently of its older transaction.
    owner.artifactWithdrawn = true;
    owner.unavailable = 'artifact_conflict';
    ws.save();
    const other = laterChild.tx.clone();
    other.inputs[0].previousOutput.txHash = hash('69');
    const normal = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) => {
      if (m === 'get_transaction') {
        if (p[0] === other.hash()) return txResponse(other);
        if (p[0] === child.tx.hash()) return reconfirmed ? txResponse(child.tx) : null;
        if (p[0] === parent.tx.hash()) return null;
      }
      if (m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === hash('44')) return parentRpc(u, m, p);
      if (m === 'send_transaction') {
        expect(p[0]).toEqual(await assemble(parent.plan, parent.signature));
        return parent.plan.txHash;
      }
      return normal(u, m, p);
    });
    await importVersion(ws, chain, 'other', undefined, { txHash: other.hash(), index: 0 }, owner.file);
    request.mockClear();
    const result = await retryRelease(new Workspace(root), chain, owner.id, parent.plan.approvalDigest);
    expect(request.mock.calls.filter(([, m]) => m === 'send_transaction')).toHaveLength(reconfirmed ? 0 : 1);
    if (!reconfirmed) expect(result).toMatchObject({ predecessor: { txHash: parent.tx.hash(), status: 'submitted' } });
    const disk = new Workspace(root);
    expect(disk.scripts.testnet[owner.exportKey]).toBeUndefined();
    expect(disk.scripts.testnet.other?.cellDeps[0].cellDep.outPoint.txHash).toBe(other.hash());
    if (mode === 'parent_imported') {
      expect(disk.scripts.testnet.incumbent).toBeUndefined();
      const incumbent = disk.entries(chain.network).find((c) => c.id === 'incumbent')!;
      expect(incumbent.replay).toBeUndefined();
      expect(disk.summary(incumbent)).toMatchObject({ usable: false, reason: 'revalidation_required' });
      expect(incumbent.ownershipWithdrawn).toBeFalsy();
    }
    const winner = mode === 'ownership_conflict' ? 'liveOwner' : dependent.exportKey;
    expect(disk.scripts.testnet[winner]?.cellDeps[0].cellDep.outPoint.txHash).toBe(laterChild.tx.hash());
    expect(request.mock.calls.some(([, m, p]) => m === 'get_transaction' && p[0] === laterChild.tx.hash())).toBe(false);
    expect(disk.entries(chain.network)[1].versions[0].inclusion).toBe(reconfirmed ? undefined : 'superseded');
    if (mode === 'parent_imported') {
      request.mockImplementation(async (u, m, p) => {
        if (m === 'get_transaction') {
          const tx = [parent.tx, laterParent.tx, laterChild.tx, other].find((t) => t.hash() === p[0]);
          return tx ? txResponse(tx) : null;
        }
        return normal(u, m, p);
      });
      await reconcile(disk, chain);
      expect(disk.scripts.testnet.incumbent?.cellDeps[0].cellDep.outPoint.txHash).toBe(parent.plan.txHash);
    }
  },
);

it('recovers a detached approved transaction while its artifact path belongs to another ID', async () => {
  const { chain, state, plan, signature, tx } = await fixture(Network.testnet, false);
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const entry = ws.entries(chain.network)[0];
  entry.artifactWithdrawn = true;
  entry.unavailable = 'artifact_conflict';
  const other = tx.clone();
  other.inputs[0].previousOutput.txHash = hash('77');
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    m === 'get_transaction' && p[0] === other.hash() ? txResponse(other) : normal(u, m, p),
  );
  await importVersion(ws, chain, 'other', undefined, { txHash: other.hash(), index: 0 }, entry.file);
  const toml = path.join(root, chain.network, entry.exportKey, 'deployment.toml');
  fs.rmSync(toml);
  state.committed = false;
  const retry = () => retryRelease(new Workspace(root), chain, entry.id, plan.approvalDigest);
  expect(await retry()).toMatchObject({ txHash: tx.hash(), usable: false, reason: 'artifact_conflict' });
  expect(await retry()).toMatchObject({ usable: false, reason: 'artifact_conflict' });
  expect(state.attempts).toBe(2);
  expect(fs.existsSync(toml)).toBe(false);
  const disk = new Workspace(root);
  expect(disk.entries(chain.network)[0].pending).toBeUndefined();
  expect(disk.scripts.testnet[plan.name]).toBeUndefined();
  expect(disk.scripts.testnet.other?.cellDeps[0].cellDep.outPoint.txHash).toBe(other.hash());
  const rebound = await importVersion(
    disk,
    chain,
    entry.id,
    undefined,
    { txHash: tx.hash(), index: 0 },
    'dist/free.bc',
  );
  expect(disk.summary(rebound).usable).toBe(true);
  expect(fs.readFileSync(toml, 'utf8')).toContain('dist/free.bc');
});

it('rejects oversized UTF-8 components and unusable export directories before persisting an import', async () => {
  const { chain, plan, state } = await fixture();
  state.committed = true;
  const ws = new Workspace(root);
  ws.save();
  const snapshot = () =>
    ['deployments.json', 'deployments-status.json', 'scripts.json'].map((f) => fs.readFileSync(ws.file(f), 'utf8'));
  const before = snapshot();
  const attempt = (key: string) =>
    withOutputLock(root, async (locked) =>
      importVersion(locked, chain, 'counter', undefined, { txHash: plan.txHash, index: 0 }, 'dist/counter.bc', key),
    );
  await expect(attempt('合约'.repeat(48))).rejects.toThrow('Invalid contract ID');
  expect(snapshot()).toEqual(before);
  const blocked = path.join(root, chain.network, 'blocked');
  fs.mkdirSync(blocked, { recursive: true });
  fs.writeFileSync(path.join(blocked, 'migrations'), 'occupied');
  await expect(attempt('blocked')).rejects.toThrow();
  expect(snapshot()).toEqual(before);
  expect((await attempt('合约.bc')).exportKey).toBe('合约.bc');
});

it.each([
  'name',
  'type_id',
  'data_hash',
  'extra receipt',
  'dep group',
  'missing capacity',
  'min_cell_capacity',
  'cell_capacity',
])('quarantines inconsistent migration %s until corrected', async (field) => {
  const { chain, plan, signature } = await fixture(Network.testnet, false);
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const v = ws.entries(chain.network)[0].versions[0];
  const file = path.join(root, chain.network, plan.name, 'migrations', v.migration);
  const broken = JSON.parse(fs.readFileSync(file, 'utf8'));
  const r = broken.cell_recipes[0];
  if (field === 'missing capacity') delete r.occupied_capacity;
  else if (field === 'extra receipt') broken.cell_recipes.push(r);
  else if (field === 'dep group') broken.dep_group_recipes.push(r);
  else r[field] = field === 'name' ? 'different.bc' : hash('cd');
  fs.writeFileSync(file, JSON.stringify(broken));
  const before = fs.readFileSync(ws.file('deployments.json'), 'utf8');
  await expect(
    withOutputLock(root, (disk) =>
      importVersion(disk, chain, plan.contractId, undefined, { txHash: plan.txHash, index: 0 }, 'dist/renamed.bc'),
    ),
  ).rejects.toThrow(/migration/);
  expect(fs.readFileSync(ws.file('deployments.json'), 'utf8')).toBe(before);
  fs.writeFileSync(ws.file('scripts.json'), '{}');
  const repair = () => withOutputLock(root, async (disk) => reconcile(disk, chain));
  await expect(repair()).rejects.toThrow(/migration/);
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(broken);
  expect(JSON.parse(fs.readFileSync(ws.file('scripts.json'), 'utf8')).testnet).toEqual({});
  expect(new Workspace(root).repairing(chain.network)).toBe(true);
  fs.writeFileSync(file, JSON.stringify({ cell_recipes: [{ ...v.receipt, type_id: null }], dep_group_recipes: [] }));
  expect((await repair())[0].usable).toBe(true);
});

it.each(['pending', 'confirmed'])(
  'retires an older replay without reactivating it after the %s successor conflicts',
  async (mode) => {
    const first = await fixture(Network.testnet, false);
    const { chain } = first;
    const ws = new Workspace(root);
    await publish(ws, chain, first.plan, first.signature, true);
    const next = await fixture(Network.testnet, false, hash('67'));
    next.state.failSend = mode === 'pending';
    const submit = publish(ws, chain, next.plan, next.signature, true);
    if (next.state.failSend) await expect(submit).rejects.toThrow('Deployment pending');
    else await submit;
    const entry = ws.entries(chain.network)[0];
    entry.versions[0].inclusion = 'superseded';
    ws.save();
    const conflicts = [first, next].map((f) => {
      const tx = f.tx.clone();
      tx.outputs[1].capacity -= BigInt(1);
      return tx;
    });
    const normal = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) => {
      if (m === 'get_transaction') {
        const t = conflicts.find((t) => t.hash() === p[0]);
        return t ? txResponse(t) : null;
      }
      return normal(u, m, p);
    });
    const retire = (f: typeof first, i: number) =>
      recoverConflict(new Workspace(root), chain, entry.id, f.plan.approvalDigest, conflicts[i].hash());
    expect(await retire(first, 0)).toMatchObject({ txHash: next.tx.hash(), status: mode, outstandingReplays: [] });
    const after = new Workspace(root).entries(chain.network)[0];
    if (mode === 'pending') expect(after.pending).toEqual(entry.pending);
    else expect(Migration.find(root, entry.exportKey, chain.network)?.cellRecipes[0].txHash).toBe(next.tx.hash());
    await retire(next, 1);
    const [record] = await reconcile(new Workspace(root), chain);
    expect(record).toMatchObject({ usable: false, reason: 'input_conflict', outstandingReplays: [] });
    expect(record.lastConfirmed).toBeUndefined();
    expect(Migration.find(root, entry.exportKey, chain.network)).toBeNull();
    const disk = new Workspace(root);
    expect(disk.entries(chain.network)[0].conflicts).toHaveLength(2);
    await expect(retryRelease(disk, chain, entry.id, first.plan.approvalDigest)).rejects.toThrow(/retired|No approved/);
    expect(new Workspace(root).scripts.testnet[entry.exportKey]).toBeUndefined();
  },
);

it('keeps export preflight read-only and ignores empty legacy directories', async () => {
  await withOutputLock(root, async (ws) => {
    ws.preflightExport(Network.testnet, 'unused');
    const dir = path.join(root, 'testnet', 'unused', 'migrations');
    expect(fs.existsSync(path.join(root, 'testnet'))).toBe(false);
    fs.mkdirSync(dir, { recursive: true });
    expect(ws.lookup(Network.testnet, 'unused', 'different.bc')).toBeUndefined();
    fs.writeFileSync(path.join(dir, '2026-01-01-000000.json'), '{}');
    expect(() => ws.lookup(Network.testnet, 'unused', 'different.bc')).toThrow('legacy export key');
  });
});

it('checks the destination before resending a detached release and keeps newer siblings quarantined', async () => {
  const { chain, plan, signature, state } = await fixture();
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const v = ws.entries(chain.network)[0].versions[0];
  const dir = path.join(root, chain.network, plan.name, 'migrations');
  const sibling = path.join(dir, '2099-01-01-000000.json');
  const broken = { cell_recipes: [{ ...v.receipt, data_hash: hash('cd') }], dep_group_recipes: [] };
  fs.writeFileSync(sibling, JSON.stringify(broken));
  state.committed = false;
  await expect(retryRelease(new Workspace(root), chain, plan.contractId, plan.approvalDigest)).rejects.toThrow(
    'newer migration',
  );
  expect(state.attempts).toBe(1);
  expect(new Workspace(root).entries(chain.network)[0].pending).toBeUndefined();
  state.committed = true;
  fs.writeFileSync(ws.file('scripts.json'), '{}');
  const repair = () => withOutputLock(root, (disk) => reconcile(disk, chain));
  await expect(repair()).rejects.toThrow('newer migration');
  expect(new Workspace(root).repairing(chain.network)).toBe(true);
  expect(JSON.parse(fs.readFileSync(sibling, 'utf8'))).toEqual(broken);
  fs.rmSync(sibling);
  expect((await repair())[0].usable).toBe(true);
  expect(Migration.find(root, plan.name, chain.network)?.cellRecipes[0].dataHash).toBe(v.receipt.data_hash);
});

it.each(process.platform === 'win32' ? ['corrupt'] : ['corrupt', 'linked TOML', 'linked receipt'])(
  'validates all rollback files before moving the first one (%s)',
  async (mode) => {
    const { chain, plan, signature, tx, state } = await fixture();
    const ws = new Workspace(root);
    await publish(ws, chain, plan, signature, true);
    const v = ws.entries(chain.network)[0].versions[0];
    const dir = path.join(root, chain.network, plan.name);
    const file = path.join(dir, 'migrations', v.migration);
    const toml = path.join(dir, 'deployment.toml');
    const damaged = mode === 'linked TOML' ? toml : file;
    const original = fs.readFileSync(damaged);
    fs.rmSync(damaged);
    if (mode === 'corrupt')
      fs.writeFileSync(
        file,
        JSON.stringify({ cell_recipes: [{ ...v.receipt, data_hash: hash('cd') }], dep_group_recipes: [] }),
      );
    else fs.symlinkSync('missing', damaged);
    const conflict = tx.clone();
    conflict.outputs[1].capacity -= BigInt(1);
    state.committed = false;
    const normal = request.getMockImplementation()!;
    request.mockImplementation(async (u, m, p) =>
      m === 'get_transaction' && p[0] === conflict.hash() ? txResponse(conflict) : normal(u, m, p),
    );
    await expect(recoverConflict(ws, chain, plan.contractId, plan.approvalDigest, conflict.hash())).rejects.toThrow(
      /migration|regular deployment/,
    );
    expect(new Workspace(root).entries(chain.network)[0].archivePending).toBe(true);
    for (const f of [file, toml]) expect(fs.lstatSync(f)).toBeDefined();
    fs.unlinkSync(damaged);
    fs.writeFileSync(damaged, original);
    await reconcile(new Workspace(root), chain);
    expect(new Workspace(root).entries(chain.network)[0].archivePending).toBeUndefined();
    for (const f of [file, toml]) expect(fs.existsSync(f)).toBe(false);
  },
);

it('returns every current and historical output for a transaction hash exactly once', async () => {
  const { chain, plan, signature, tx } = await fixture(Network.testnet, false);
  const shared = tx.clone();
  shared.outputs[1] = shared.outputs[0];
  shared.outputsData[1] = shared.outputsData[0];
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    m === 'get_transaction' && p[0] === shared.hash() ? txResponse(shared) : normal(u, m, p),
  );
  const ws = new Workspace(root);
  const point = { txHash: shared.hash(), index: 0 };
  await importVersion(ws, chain, plan.contractId, undefined, point, 'old.bc', plan.name);
  await publish(ws, chain, plan, signature, true);
  await importVersion(ws, chain, 'second', undefined, { ...point, index: 1 }, 'second.bc');
  jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
  await contractRecords('status', shared.hash(), { network: chain.network, output: root });
  expect(logger.result).toHaveBeenLastCalledWith(
    expect.objectContaining({
      records: [
        expect.objectContaining({
          id: 'second',
          status: 'confirmed',
          lastConfirmed: expect.objectContaining({ index: 1 }),
        }),
        expect.objectContaining({
          id: plan.contractId,
          status: 'historical',
          txHash: shared.hash(),
          index: 0,
          inclusion: 'confirmed',
        }),
      ],
    }),
  );
});

it('preserves both archives when the same transaction rolls back twice and recovery is interrupted', async () => {
  const { chain, plan, signature, state, tx } = await fixture();
  const conflicting = tx.clone();
  conflicting.outputs[1].capacity -= BigInt(1);
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    m === 'get_transaction' && p[0] === conflicting.hash() ? txResponse(conflicting) : normal(u, m, p),
  );
  const dir = path.join(root, chain.network, plan.name, 'orphaned');
  let original = '';
  for (const round of [1, 2]) {
    const ws = new Workspace(root);
    await publish(ws, chain, plan, signature, true);
    state.committed = false;
    const retire = () => recoverConflict(ws, chain, plan.contractId, plan.approvalDigest, conflicting.hash());
    const earlier = path.join(dir, plan.txHash, 'deployment.toml');
    if (round === 1) {
      await retire();
      original = fs.readFileSync(earlier, 'utf8');
    } else {
      const rename = fs.renameSync;
      const crash = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (path.basename(String(from)) === 'deployment.toml') throw Error('archive interrupted');
        rename(from, to);
      });
      await expect(retire()).rejects.toThrow('archive interrupted');
      crash.mockRestore();
      expect(new Workspace(root).entries(chain.network)[0].archivePending).toBe(true);
      await reconcile(new Workspace(root), chain);
      expect(fs.readFileSync(earlier, 'utf8')).toBe(original);
      expect(fs.readFileSync(path.join(dir, plan.txHash + '-2', 'deployment.toml'), 'utf8')).toBe(original);
      expect(new Workspace(root).entries(chain.network)[0].archivePending).toBeUndefined();
    }
  }
  const file = path.join(root, plan.name);
  fs.writeFileSync(file, 'upgrade');
  const receipt = fs.readdirSync(path.join(dir, plan.txHash)).find((f) => f.endsWith('.json'))!;
  jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
  await expect(
    runDeployments(
      [file],
      'upgrade',
      { id: plan.contractId, network: chain.network, output: root, migration: path.join(dir, plan.txHash, receipt) },
      hash('17'),
      new Set(),
    ),
  ).rejects.toThrow('contract import');
});

it('repairs missing compatibility files on ordinary status and preserves contradictory evidence', async () => {
  const { chain, plan, signature } = await fixture();
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const v = ws.entries(chain.network)[0].versions[0];
  const dir = path.join(root, chain.network, plan.name);
  const file = path.join(dir, 'migrations', v.migration);
  const toml = path.join(dir, 'deployment.toml');
  const original = fs.readFileSync(toml, 'utf8');
  fs.unlinkSync(toml);
  fs.unlinkSync(file);
  const status = () => withOutputLock(root, (disk) => reconcile(disk, chain));
  expect(new Workspace(root).splitExport).toBe(false);
  expect((await status())[0].usable).toBe(true);
  expect(fs.readFileSync(toml, 'utf8')).toBe(original);
  expect(Migration.find(root, plan.name, chain.network)?.cellRecipes[0].txHash).toBe(plan.txHash);
  for (const target of [file, toml]) {
    const broken =
      target === toml
        ? original.replace(plan.name, 'other.bc')
        : JSON.stringify({ cell_recipes: [{ ...v.receipt, data_hash: hash('ad') }], dep_group_recipes: [] });
    fs.writeFileSync(target, broken);
    await expect(status()).rejects.toThrow(/Conflicting/);
    expect(fs.readFileSync(target, 'utf8')).toBe(broken);
    const disk = new Workspace(root);
    expect(disk.summary(disk.entries(chain.network)[0])).toMatchObject({ usable: false, reason: 'export_conflict' });
    expect(disk.scripts.testnet[plan.name]).toBeUndefined();
    fs.unlinkSync(target);
    expect((await status())[0].usable).toBe(true);
  }
});

it('keeps case-aliased ID and key usable and decodes mixed-case legacy outpoints consistently', async () => {
  const { chain, plan, state } = await fixture(Network.testnet, false);
  state.committed = true;
  const point = { txHash: plan.txHash, index: 0 };
  const ws = new Workspace(root);
  ws.scripts.testnet['counter.bc'] = legacyScript(plan, ('0x' + plan.txHash.slice(2).toUpperCase()) as ccc.Hex);
  await reconcile(ws, chain);
  await expect(importVersion(ws, chain, 'second', undefined, point, 'second.bc')).rejects.toThrow('export key');
  await importVersion(ws, chain, 'Counter.bc', undefined, point, 'dist/counter.bc', 'counter.bc');
  const disk = new Workspace(root);
  expect(disk.lookup(chain.network, 'Counter.bc', 'counter.bc')?.managed).toBe(true);
  await expect(importVersion(disk, chain, 'Counter.bc', undefined, point, 'dist/new.bc')).resolves.toMatchObject({
    file: 'dist/new.bc',
  });
  const alias = path.join(root, chain.network, 'Counter.bc');
  if (!fs.existsSync(alias)) {
    fs.mkdirSync(path.join(alias, 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(alias, 'migrations', '2099-01-01-000000.json'), '{}');
    expect(() => disk.lookup(chain.network, 'Counter.bc', 'counter.bc')).toThrow('legacy export key');
  } else {
    expect(() => disk.lookup(chain.network, 'different', 'COUNTER.BC')).toThrow('another deployment');
  }
});

it.each([false, true])(
  'pins the TOML before submission and preserves an intervening edit (existing %s)',
  async (existing) => {
    const first = await fixture(Network.testnet, false);
    const { chain } = first;
    const ws = new Workspace(root);
    if (existing) await publish(ws, chain, first.plan, first.signature, true);
    const candidate = existing ? await fixture(Network.testnet, false, hash('68')) : first;
    const { state, plan, signature } = candidate;
    state.failSend = true;
    await expect(publish(ws, chain, plan, signature, true)).rejects.toThrow('Deployment pending');
    const dir = path.join(root, chain.network, plan.name);
    const file = path.join(dir, 'deployment.toml');
    const old = existing ? fs.readFileSync(file, 'utf8') : null;
    fs.mkdirSync(dir, { recursive: true });
    const edit = '[[cells]]\nname = "unrelated"\n';
    fs.writeFileSync(file, edit);
    await expect(retryRelease(new Workspace(root), chain, plan.contractId, plan.approvalDigest)).rejects.toThrow(
      /TOML/,
    );
    expect(state.attempts).toBe(1);
    state.committed = true;
    const status = () => withOutputLock(root, (disk) => reconcile(disk, chain));
    await expect(status()).rejects.toThrow(/TOML/);
    const blocked = new Workspace(root);
    expect(blocked.entries(chain.network)[0].pending?.plan.txHash).toBe(plan.txHash);
    expect(blocked.scripts.testnet[plan.name]).toBeUndefined();
    expect(fs.readFileSync(file, 'utf8')).toBe(edit);
    if (old) fs.writeFileSync(file, old);
    else fs.unlinkSync(file);
    expect((await status())[0]).toMatchObject({ txHash: plan.txHash, usable: true });
    expect(fs.readFileSync(file, 'utf8')).toContain(plan.name);
  },
);

it.each([false, true])('withdraws later spent exports despite an earlier local conflict (split %s)', async (split) => {
  const first = await fixture(Network.testnet, false);
  const { chain } = first;
  const ws = new Workspace(root);
  await publish(ws, chain, first.plan, first.signature, true);
  const original = request.getMockImplementation()!;
  const second = await fixture(Network.testnet, false, hash('69'), 'later');
  await publish(ws, chain, second.plan, second.signature, true);
  second.state.spent = true;
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    (m === 'get_transaction' && p[0] === first.plan.txHash) ||
    (m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === first.plan.txHash)
      ? original(u, m, p)
      : normal(u, m, p),
  );
  const toml = path.join(root, chain.network, first.plan.name, 'deployment.toml');
  fs.writeFileSync(toml, 'name = "conflict"\n');
  if (split) fs.unlinkSync(ws.file('deployments-status.json'));
  await expect(withOutputLock(root, (disk) => reconcile(disk, chain))).rejects.toThrow('Conflicting deployment TOML');
  const disk = new Workspace(root);
  expect(disk.entries(chain.network).map((c) => c.unavailable)).toEqual(['export_conflict', 'cell_spent']);
  expect(disk.repairing(chain.network)).toBe(split);
  expect(JSON.parse(fs.readFileSync(ws.file('scripts.json'), 'utf8')).testnet).toEqual({});
});

it('reserves equivalent pending names before directory creation and rechecks them at confirmation', async () => {
  const { chain, plan, state } = await pendingFixture();
  await withOutputLock(root, async (ws) => {
    const fold = ws.nameKey('A') === ws.nameKey('a');
    expect(fold).toBe(fs.existsSync(ws.file('.OFFCKB-DEPLOY.LOCK')));
    if (!fold) jest.spyOn(ws, 'nameKey').mockImplementation((s) => s.toLowerCase());
    expect(fs.existsSync(path.join(root, chain.network, plan.name))).toBe(false);
    expect(() => ws.lookup(chain.network, 'different', plan.name.toUpperCase())).toThrow('another deployment');
    const original = ws.entries(chain.network)[0];
    ws.journal.contracts.push({
      ...original,
      id: 'different',
      exportKey: plan.name.toUpperCase(),
      file: 'other.bc',
      pending: undefined,
    });
    ws.save();
    state.committed = true;
    await expect(reconcile(ws, chain)).rejects.toThrow('another deployment');
    expect(original.pending).toBeDefined();
    expect(ws.scripts.testnet[plan.name]).toBeUndefined();
    expect(fs.existsSync(path.join(root, chain.network, plan.name))).toBe(false);
  });
});

it('keeps a pending artifact collision isolated and checks later spent outputs', async () => {
  const a = path.join(root, 'first.bc');
  const b = path.join(root, 'second.bc');
  const relative = (f: string) => path.relative(process.cwd(), f).split(path.sep).join('/');
  fs.writeFileSync(a, 'test artifact');
  fs.writeFileSync(b, 'test artifact');
  const first = await fixture(Network.testnet, false, hash('44'), 'first', relative(a));
  const { chain } = first;
  first.state.failSend = true;
  const ws = new Workspace(root);
  await expect(publish(ws, chain, first.plan, first.signature, true)).rejects.toThrow('Deployment pending');
  const prior = request.getMockImplementation()!;
  const second = await fixture(Network.testnet, false, hash('68'), 'second', relative(b));
  await publish(ws, chain, second.plan, second.signature, true);
  fs.unlinkSync(b);
  fs.linkSync(a, b);
  first.state.committed = true;
  second.state.spent = true;
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    (m === 'get_transaction' && p[0] === first.plan.txHash) ||
    (m === 'get_live_cell' && (p[0] as { tx_hash: string }).tx_hash === first.plan.txHash)
      ? prior(u, m, p)
      : normal(u, m, p),
  );
  const status = () => withOutputLock(root, (disk) => reconcile(disk, chain));
  await expect(status()).rejects.toThrow('artifact belongs');
  const disk = new Workspace(root);
  const [pending, later] = disk.entries(chain.network);
  expect(pending.pending?.plan).toEqual(first.plan);
  expect(later.unavailable).toBe('cell_spent');
  expect(disk.scripts.testnet).toEqual({});
  fs.unlinkSync(b);
  fs.writeFileSync(b, 'test artifact');
  expect((await status())[0].usable).toBe(true);
  expect(first.state.attempts).toBe(1);
});

it('validates an unbound legacy TOML against an explicit artifact before opening the signer', async () => {
  const { chain, plan, state, signature } = await fixture();
  const file = path.join(root, plan.name);
  fs.writeFileSync(file, 'test artifact');
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const v = ws.entries(chain.network)[0].versions[0];
  const dir = path.join(root, chain.network, plan.name);
  const toml = path.join(dir, 'deployment.toml');
  const legacy = fs.readFileSync(toml, 'utf8').replace('dist/counter.bc', file.split(path.sep).join('/'));
  fs.writeFileSync(toml, legacy);
  // Keep only the legacy migration, script and absolute-path TOML.
  for (const f of ['deployments-status.json', 'deployments.json']) fs.unlinkSync(ws.file(f));
  const point = { txHash: plan.txHash, index: 0 };
  await importVersion(new Workspace(root), chain, plan.contractId, v.receipt, point, '');
  expect(fs.readFileSync(toml, 'utf8')).toBe(legacy);
  jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
  const tool = jest
    .spyOn(toolModule, 'withDeployTool')
    .mockImplementation(async (_, cb) => cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool));
  const upgrade = () =>
    runDeployments(
      [file],
      'upgrade',
      { id: plan.contractId, network: chain.network, output: root },
      hash('17'),
      new Set(),
    );
  const edit = legacy.replace('counter.bc', 'other.bc');
  fs.writeFileSync(toml, edit);
  await expect(upgrade()).rejects.toThrow('reimport it with --artifact');
  expect(tool).not.toHaveBeenCalled();
  expect(fs.readFileSync(toml, 'utf8')).toBe(edit);
  fs.writeFileSync(toml, legacy);
  expect((await upgrade()).releases[0].status).toBe('unchanged');
  expect(new Workspace(root).entries(chain.network)[0].file).toContain(plan.name);
  expect(state.attempts).toBe(1);
});

it('preserves edited TOML on a receipt-only refresh and replaces it only for an explicit rebind', async () => {
  const { chain, plan, signature } = await fixture();
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const v = ws.entries(chain.network)[0].versions[0];
  const file = path.join(root, chain.network, plan.name, 'deployment.toml');
  const original = fs.readFileSync(file, 'utf8');
  const refresh = (artifact = '') =>
    importVersion(new Workspace(root), chain, plan.contractId, v.receipt, { txHash: plan.txHash, index: 0 }, artifact);
  const comment = '# local comment\n' + original;
  fs.writeFileSync(file, comment);
  await refresh();
  expect(fs.readFileSync(file, 'utf8')).toBe(comment);
  const edit = original.replace('counter.bc', 'edited.bc');
  fs.writeFileSync(file, edit);
  await expect(reconcile(new Workspace(root), chain)).rejects.toThrow('Conflicting deployment TOML');
  await expect(refresh()).rejects.toThrow('Conflicting deployment TOML');
  expect(fs.readFileSync(file, 'utf8')).toBe(edit);
  expect(new Workspace(root).scripts.testnet[plan.name]).toBeUndefined();
  await refresh('dist/rebound.bc');
  expect(fs.readFileSync(file, 'utf8')).toContain('dist/rebound.bc');
  expect(new Workspace(root).scripts.testnet[plan.name]?.codeHash).toBe(plan.typeId);
});

it('persists a verified spend before a direct receipt refresh encounters a TOML conflict', async () => {
  const { chain, plan, signature, state } = await fixture(Network.testnet, false);
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const v = ws.entries(chain.network)[0].versions[0];
  const file = path.join(root, chain.network, plan.name, 'deployment.toml');
  const edit = 'name = "edited"\n';
  fs.writeFileSync(file, edit);
  state.spent = true;
  await expect(
    importVersion(ws, chain, plan.contractId, v.receipt, { txHash: plan.txHash, index: 0 }, ''),
  ).rejects.toThrow('Conflicting deployment TOML');
  const disk = new Workspace(root);
  expect(disk.summary(disk.entries(chain.network)[0])).toMatchObject({ reason: 'cell_spent', usable: false });
  expect(disk.scripts.testnet[plan.name]).toBeUndefined();
  expect(fs.readFileSync(file, 'utf8')).toBe(edit);
});

it.each(['edited', 'sibling', 'sibling before successor', 'successor'])(
  'checks pending promotion against the recorded predecessor and effective migration (%s)',
  async (mode) => {
    const first = await fixture(Network.testnet, false);
    const { chain, plan } = first;
    const ws = new Workspace(root);
    await publish(ws, chain, plan, first.signature, true);
    const next = await fixture(Network.testnet, false, hash('66'));
    next.state.failSend = true;
    await expect(publish(ws, chain, next.plan, next.signature, true)).rejects.toThrow('Deployment pending');
    next.state.committed = true;
    const v = ws.entries(chain.network)[0].versions[0];
    const dir = path.join(root, chain.network, plan.name, 'migrations');
    const recorded = path.join(dir, v.migration);
    const prior = fs.readFileSync(recorded);
    const file = mode === 'edited' ? recorded : path.join(dir, '2099-01-01-000000.json');
    const injected = JSON.stringify({
      cell_recipes: [{ ...v.receipt, tx_hash: mode === 'successor' ? next.plan.txHash : hash('12') }],
      dep_group_recipes: [],
    });
    fs.writeFileSync(file, injected);
    if (mode === 'sibling before successor') {
      fs.writeFileSync(
        path.join(dir, '2099-01-02-000000.json'),
        JSON.stringify({ cell_recipes: [{ ...v.receipt, tx_hash: next.plan.txHash }], dep_group_recipes: [] }),
      );
    }
    const status = () => withOutputLock(root, (disk) => reconcile(disk, chain));
    if (mode !== 'successor') {
      await expect(status()).rejects.toThrow(/migration/);
      const blocked = new Workspace(root);
      expect(blocked.entries(chain.network)[0].pending?.plan.txHash).toBe(next.plan.txHash);
      expect(blocked.scripts.testnet[plan.name]).toBeUndefined();
      expect(fs.readFileSync(file, 'utf8')).toBe(injected);
      if (mode === 'edited') fs.writeFileSync(recorded, prior);
      else fs.unlinkSync(file);
    }
    expect((await status())[0]).toMatchObject({ usable: true, txHash: next.plan.txHash });
    expect(fs.readdirSync(dir)).toHaveLength(2);
    expect(fs.readFileSync(recorded)).toEqual(prior);
  },
);

it('clears a resolved artifact withdrawal on receipt refresh without replacing local TOML', async () => {
  const { chain, plan, state, tx } = await fixture(Network.testnet, false);
  state.committed = true;
  const other = tx.clone();
  other.inputs[0].previousOutput.txHash = hash('68');
  const normal = request.getMockImplementation()!;
  request.mockImplementation(async (u, m, p) =>
    m === 'get_transaction' && p[0] === other.hash() ? txResponse(other) : normal(u, m, p),
  );
  const ws = new Workspace(root);
  const a = path.join(root, 'a.bc'),
    b = path.join(root, 'b.bc');
  fs.writeFileSync(a, 'a');
  fs.writeFileSync(b, 'b');
  const point = { txHash: plan.txHash, index: 0 };
  const c = await importVersion(ws, chain, 'first', undefined, point, a);
  await importVersion(ws, chain, 'second', undefined, { txHash: other.hash(), index: 0 }, b);
  fs.unlinkSync(b);
  fs.linkSync(a, b);
  await reconcile(ws, chain);
  expect(c.artifactWithdrawn).toBe(true);
  fs.unlinkSync(b);
  fs.writeFileSync(b, 'b');
  const file = path.join(root, chain.network, 'first', 'deployment.toml');
  const comment = '# keep\n' + fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, comment);
  const disk = new Workspace(root);
  const refreshed = await importVersion(disk, chain, c.id, c.versions[0].receipt, point, '');
  expect(disk.summary(refreshed).usable).toBe(true);
  expect(disk.scripts.testnet.first?.cellDeps[0].cellDep.outPoint.txHash).toBe(plan.txHash);
  expect(fs.readFileSync(file, 'utf8')).toBe(comment);
});

it('prefers a later historical approval over a retired attempt for the same output', async () => {
  const { chain, plan, signature, state } = await fixture(Network.testnet, false);
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const original = request.getMockImplementation()!;
  const next = await fixture(Network.testnet, false, hash('64'));
  await publish(ws, chain, next.plan, next.signature, true);
  const entry = ws.entries(chain.network)[0];
  entry.versions[0].inclusion = 'superseded';
  entry.conflicts = [
    { txHash: plan.txHash, approvalDigest: 'retired', attempts: 1, conflictingTx: hash('09'), blockHash: hash('ab') },
  ];
  ws.save();
  request.mockImplementation(original);
  for (const committed of [false, true]) {
    state.committed = committed;
    const [record] = await historicalStatus(new Workspace(root), chain, plan.txHash);
    expect(record).toMatchObject({
      approvalDigest: plan.approvalDigest,
      inclusion: committed ? 'confirmed' : 'unconfirmed',
    });
  }
});

it.each(['intact', 'data_hash', 'tx_hash', 'index', 'type_id', 'legacy type mismatch'])(
  'checks surviving history before promoting after a missing predecessor (%s)',
  async (mode) => {
    const first = await fixture(Network.testnet, false);
    const { chain, plan } = first;
    const ws = new Workspace(root);
    await publish(ws, chain, plan, first.signature, true);
    const second = await fixture(Network.testnet, false, hash('67'));
    await publish(ws, chain, second.plan, second.signature, true);
    const third = await fixture(Network.testnet, false, hash('68'));
    third.state.failSend = true;
    await expect(publish(ws, chain, third.plan, third.signature, true)).rejects.toThrow('Deployment pending');
    const { versions } = ws.entries(chain.network)[0];
    const dir = path.join(root, chain.network, plan.name, 'migrations');
    const firstFile = path.join(dir, versions[0].migration);
    const prior = fs.readFileSync(firstFile);
    fs.unlinkSync(path.join(dir, versions[1].migration));
    versions[1].migration = '2099-01-01-235959.json';
    ws.save();
    const check = () => withOutputLock(root, (disk) => reconcile(disk, chain));
    if (mode !== 'intact') {
      const legacy = mode === 'legacy type mismatch';
      const file = legacy ? path.join(dir, '2020-01-01-000000.json') : firstFile;
      const wrong = { ...versions[0].receipt, [legacy ? 'type_id' : mode]: mode === 'index' ? 1 : hash('19') };
      const contents = JSON.stringify({ cell_recipes: [wrong], dep_group_recipes: [] });
      fs.writeFileSync(file, contents);
      await expect(
        retryRelease(new Workspace(root), chain, plan.contractId, third.plan.approvalDigest),
      ).rejects.toThrow('Conflicting migration');
      expect(third.state.attempts).toBe(1);
      third.state.committed = true;
      await expect(check()).rejects.toThrow('Conflicting migration');
      const disk = new Workspace(root);
      expect(disk.entries(chain.network)[0].pending?.plan.txHash).toBe(third.plan.txHash);
      expect(disk.scripts.testnet[plan.name]).toBeUndefined();
      expect(fs.readFileSync(file, 'utf8')).toBe(contents);
      if (legacy) fs.unlinkSync(file);
      else fs.writeFileSync(file, prior);
    }
    third.state.committed = true;
    const [status] = await check();
    expect(status).toMatchObject({ usable: true, txHash: third.plan.txHash });
    expect(new Workspace(root).entries(chain.network)[0].versions[2].migration).toBe('2099-01-02-000000.json');
    expect(Migration.find(root, plan.name, chain.network)?.cellRecipes[0].txHash).toBe(third.plan.txHash);
    expect(fs.readFileSync(firstFile)).toEqual(prior);
  },
);

it('retries the latest eligible predecessor even if an older attempt retired the same approval', async () => {
  const { chain, plan, signature } = await fixture(Network.testnet, false);
  const ws = new Workspace(root);
  await publish(ws, chain, plan, signature, true);
  const original = request.getMockImplementation()!;
  const next = await fixture(Network.testnet, false, hash('67'));
  await publish(ws, chain, next.plan, next.signature, true);
  const { versions } = ws.entries(chain.network)[0];
  versions[0].inclusion = 'superseded';
  versions.unshift({ ...versions[0], inclusion: 'conflicted', archived: true });
  ws.save();
  request.mockImplementation(original);
  const retry = () => retryRelease(new Workspace(root), chain, plan.contractId, plan.approvalDigest);
  expect(await retry()).toMatchObject({ predecessor: { status: 'known', txHash: plan.txHash } });
  const disk = new Workspace(root);
  const history = disk.entries(chain.network)[0].versions;
  expect(history[0].inclusion).toBe('conflicted');
  expect(history[1].inclusion).toBeUndefined();
  history[1].inclusion = 'conflicted';
  disk.save();
  await expect(retry()).rejects.toThrow('retired');
});

it('rejects a conflicting first-release receipt before retry and reuses the exact receipt', async () => {
  const { chain, plan, state } = await pendingFixture(false);
  const dir = path.join(root, chain.network, plan.name, 'migrations');
  fs.mkdirSync(dir, { recursive: true });
  const filename = '2025-01-01-000000.json';
  const write = (tx_hash: string) =>
    fs.writeFileSync(
      path.join(dir, filename),
      JSON.stringify({
        cell_recipes: [
          {
            name: plan.name,
            tx_hash,
            index: 0,
            occupied_capacity: plan.artifact.size * 1e8,
            data_hash: plan.artifact.dataHash,
            type_id: null,
          },
        ],
        dep_group_recipes: [],
      }),
    );
  const retry = () => retryRelease(new Workspace(root), chain, plan.contractId, plan.approvalDigest);
  write(hash('69'));
  await expect(retry()).rejects.toThrow('Conflicting migration');
  expect(state.attempts).toBe(1);
  expect(new Workspace(root).entries(chain.network)[0].pending?.plan).toEqual(plan);
  write(plan.txHash);
  expect(await retry()).toMatchObject({ usable: true, txHash: plan.txHash });
  expect(state.attempts).toBe(2);
  expect(fs.readdirSync(dir)).toEqual([filename]);
});

it.each(['z.json', '01.json', '2030-02-29-120000.json', '2030-02-28-240000.json', 'x'.repeat(201) + '.json'])(
  'does not retry or adopt an exact receipt with an invalid filename (%s)',
  async (name) => {
    const { chain, plan, state } = await pendingFixture(false);
    const dir = path.join(root, chain.network, plan.name, 'migrations');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, name);
    const data = JSON.stringify({
      cell_recipes: [
        {
          name: plan.name,
          tx_hash: plan.txHash,
          index: 0,
          occupied_capacity: plan.artifact.size * 1e8,
          data_hash: plan.artifact.dataHash,
        },
      ],
      dep_group_recipes: [],
    });
    fs.writeFileSync(file, data);
    const rejected = /migration timestamp|deployment name/;
    await expect(retryRelease(new Workspace(root), chain, plan.contractId, plan.approvalDigest)).rejects.toThrow(
      rejected,
    );
    expect(state.attempts).toBe(1);
    state.committed = true;
    const check = () => withOutputLock(root, (disk) => reconcile(disk, chain));
    await expect(check()).rejects.toThrow(rejected);
    const entry = new Workspace(root).entries(chain.network)[0];
    expect(entry.versions).toHaveLength(0);
    expect(entry.pending?.plan.txHash).toBe(plan.txHash);
    expect(fs.readFileSync(file, 'utf8')).toBe(data);
    const valid = '2024-02-29-000000.json';
    fs.renameSync(file, path.join(dir, valid));
    expect((await check())[0]).toMatchObject({ usable: true, txHash: plan.txHash });
    expect(new Workspace(root).entries(chain.network)[0].versions[0].migration).toBe(valid);
    expect(fs.readdirSync(dir)).toEqual([valid]);
  },
);

it('adopts the latest legacy receipt while preserving earlier unjournaled versions', async () => {
  const { chain, plan, state } = await fixture(Network.testnet, false);
  state.committed = true;
  const dir = path.join(root, chain.network, plan.name, 'migrations');
  fs.mkdirSync(dir, { recursive: true });
  const receipt = {
    name: plan.name,
    tx_hash: plan.txHash,
    index: 0,
    occupied_capacity: plan.artifact.size * 1e8,
    data_hash: plan.artifact.dataHash,
  };
  const older = '2024-02-29-235959.json';
  const newer = '2024-03-01-000000.json';
  const save = (name: string, record: typeof receipt) =>
    fs.writeFileSync(path.join(dir, name), JSON.stringify({ cell_recipes: [record], dep_group_recipes: [] }));
  save(older, { ...receipt, tx_hash: hash('42'), data_hash: hash('16') });
  save(newer, receipt);
  const ws = new Workspace(root);
  const imported = await importVersion(ws, chain, plan.contractId, receipt, { txHash: plan.txHash, index: 0 }, '');
  expect(imported.versions.map((v) => v.migration)).toEqual([newer]);
  expect(fs.readdirSync(dir).sort()).toEqual([older, newer]);
  expect(ws.summary(imported).usable).toBe(true);
});

describe('directory deployment review regressions', () => {
  async function managed(typeId = false) {
    const file = path.join(root, 'renamed.bc');
    fs.writeFileSync(file, 'test artifact');
    const binding = path.relative(process.cwd(), file).split(path.sep).join('/');
    const f = await fixture(Network.testnet, typeId, hash('44'), 'counter', binding);
    const ws = new Workspace(root);
    await publish(ws, f.chain, f.plan, f.signature, true);
    jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(f.chain);
    const tool = jest.spyOn(toolModule, 'withDeployTool').mockRejectedValue(new Error('reached generator'));
    const run = (key = hash('17'), firstOnly = false, target = file) =>
      runDeployments(
        [target],
        'deploy',
        { network: f.chain.network, output: root, typeId, firstOnly },
        key,
        new Set(),
        true,
      );
    return { ...f, ws, run, tool, file };
  }

  it.each([
    [false, false],
    [true, false],
    [true, true],
  ])(
    'stops before preparing a managed output spent while the first release confirmed (Type ID %s, split %s)',
    async (typeId, split) => {
      const { chain, file, tool, state, plan, signature, ws } = await managed(typeId);
      const first = path.join(root, 'first.bc');
      fs.writeFileSync(first, 'first');
      tool.mockResolvedValueOnce({ plan, signature });
      const submit = jest.spyOn(releaseModule, 'publish').mockImplementationOnce(async (locked) => {
        const prior = structuredClone(ws.entries(chain.network)[0]);
        prior.id = prior.exportKey = 'first.bc';
        prior.file = prior.versions[0].file = path.relative(process.cwd(), first).split(path.sep).join('/');
        prior.versions[0].receipt.name = prior.exportKey;
        prior.versions[0].receipt.tx_hash = hash('56');
        if (typeId) prior.versions[0].receipt.type_id = hash('57');
        locked.journal.contracts.push(prior);
        locked.save();
        state.spent = true;
        if (split) {
          const rename = fs.renameSync;
          jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
            if (path.basename(String(to)) === 'deployments-status.json') throw Error('status rename failure');
            rename(from, to);
          });
        }
        return locked.summary(prior);
      });
      await expect(
        runDeployments(
          [first, file],
          'deploy',
          { network: chain.network, output: root, typeId },
          hash('17'),
          new Set(),
          true,
        ),
      ).rejects.toMatchObject({
        message: expect.stringContaining(split ? 'status rename failure' : 'contract'),
        details: {
          stoppedAt: 'counter',
          counts: { deployed: split ? 0 : 1, failed: split ? 2 : 1 },
          releases: [{ id: 'first.bc', txHash: hash('56'), usable: !split }],
        },
      });
      expect(tool).toHaveBeenCalledTimes(1);
      expect(submit).toHaveBeenCalledTimes(1);
      expect(new Workspace(root).scripts.testnet['counter.bc']).toBeUndefined();
    },
  );

  it.each([1, 2])(
    'withholds an unavailable predecessor when the depth RPC fails during managed check %s',
    async (stage) => {
      const { run, chain, tool } = await managed(true);
      const normal = request.getMockImplementation()!;
      let reads = 0;
      request.mockImplementation(async (url, method, params) => {
        if (method === 'get_live_cell' && ++reads === stage) return { status: 'unknown' };
        if (reads === stage && method === 'get_block_hash') throw Error('depth RPC offline');
        return normal(url, method, params);
      });
      await expect(run()).rejects.toThrow('depth RPC offline');
      const disk = new Workspace(root);
      expect(disk.summary(disk.entries(chain.network)[0])).toMatchObject({
        usable: false,
        reason: 'revalidation_required',
      });
      expect(disk.scripts.testnet['counter.bc']).toBeUndefined();
      expect(tool).not.toHaveBeenCalled();
      request.mockImplementation(normal);
      expect((await reconcile(disk, chain))[0].usable).toBe(true);
    },
  );

  it('classifies a detached predecessor as a rollback after validation finds it unavailable', async () => {
    const { run, tool, chain, state, plan } = await managed(true);
    tool.mockImplementationOnce(async (_, cb) => {
      state.canonical = false;
      request.mockResolvedValueOnce({ status: 'unknown' });
      return cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool);
    });
    await expect(run()).rejects.toThrow('Input is not live');
    const disk = new Workspace(root);
    expect(disk.summary(disk.entries(chain.network)[0])).toMatchObject({ usable: false, reason: 'reorg_rollback' });
    expect(disk.scripts.testnet['counter.bc']).toBeUndefined();
  });

  it.each([0, 1])(
    'only withdraws an unavailable predecessor with matching output index %s when RPC goes offline',
    async (index) => {
      const { tool, chain, plan, run } = await managed(true);
      tool.mockImplementationOnce(async (_, cb) => {
        request.mockResolvedValueOnce({ status: 'dead' }).mockRejectedValue(new Error('offline'));
        if (index === 1) await readLiveCell(chain.rpcUrl, ccc.OutPoint.from({ txHash: plan.txHash, index }));
        return cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool);
      });
      await expect(run()).rejects.toThrow('Input is not live: ' + plan.txHash + ':' + index);
      const disk = new Workspace(root);
      expect(disk.summary(disk.entries(chain.network)[0]).usable).toBe(index !== 0);
      if (index === 0) expect(disk.entries(chain.network)[0].unavailable).toBe('revalidation_required');
      expect(!!disk.scripts.testnet['counter.bc']).toBe(index !== 0);
    },
  );

  it.each([
    ['adopt', true],
    ['adopt', false],
    ['rebind', true],
    ['rebind', false],
  ] as const)('reports unchanged %s only after status replacement (visible %s)', async (kind, visible) => {
    const { tool, chain, plan, run, ws } = await managed(true);
    const target = path.join(root, 'counter.bc');
    fs.writeFileSync(target, 'test artifact');
    if (kind === 'adopt') {
      for (const name of ['deployments.json', 'deployments-status.json']) fs.unlinkSync(ws.file(name));
      fs.unlinkSync(path.join(root, chain.network, 'counter.bc', 'deployment.toml'));
    } else {
      const entry = ws.entries(chain.network)[0];
      entry.managed = false;
      entry.id = entry.exportKey;
      ws.save();
    }
    tool.mockImplementationOnce(async (_, cb) => {
      const result = await cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool);
      const remove = fs.rmSync;
      const rename = fs.renameSync;
      if (visible)
        jest.spyOn(fs, 'rmSync').mockImplementation((file, opts) => {
          if (path.basename(String(file)).startsWith('deployments-status.json.')) throw Error('status cleanup failure');
          return remove(file, opts);
        });
      else
        jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
          if (path.basename(String(to)) === 'deployments-status.json') throw Error('status rename failure');
          rename(from, to);
        });
      return result;
    });
    await expect(run(hash('17'), false, target)).rejects.toMatchObject({
      details: {
        counts: { unchanged: visible ? 1 : 0, failed: visible ? 0 : 1 },
        releases: visible ? [{ id: 'counter.bc', status: 'unchanged', txHash: plan.txHash }] : [],
        ...(visible ? { cleanupErrors: ['status cleanup failure'] } : {}),
      },
    });
  });

  it.each(['sign', 'submit'])('withdraws the spent managed predecessor when %s validation fails', async (stage) => {
    const { chain, tool, state, plan, run, signature } = await managed(true);
    tool.mockImplementationOnce(async (_, cb) =>
      cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool),
    );
    const previous = {
      outPoint: { tx_hash: plan.txHash, index: '0x0' },
      typeId: plan.typeId!,
      dataHash: plan.artifact.dataHash,
    };
    jest.spyOn(prepareModule, 'prepareContract').mockResolvedValueOnce({ ...plan, previous });
    const fail = async () => {
      state.spent = true;
      throw new Error('validation detected spent predecessor');
    };
    const signing = jest.spyOn(signModule, 'signPlan');
    if (stage === 'sign') signing.mockImplementationOnce(fail);
    else {
      signing.mockResolvedValueOnce(signature);
      jest.spyOn(signModule, 'checkSubmission').mockImplementationOnce(fail);
    }
    await expect(run()).rejects.toThrow('validation detected spent predecessor');
    const disk = new Workspace(root);
    expect(disk.scripts.testnet['counter.bc']).toBeUndefined();
    expect(disk.entries(chain.network)[0].pending).toBeUndefined();
    expect(state.attempts).toBe(1);
  });

  it.each([true, false])('counts a confirmed export only after status replacement (replaced %s)', async (replaced) => {
    const { chain, plan, signature, state } = await fixture();
    const target = path.join(root, plan.name);
    fs.writeFileSync(target, 'test artifact');
    jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
    jest.spyOn(toolModule, 'withDeployTool').mockResolvedValueOnce({ plan, signature });
    const rename = fs.renameSync;
    const remove = fs.rmSync;
    if (replaced)
      jest.spyOn(fs, 'rmSync').mockImplementation((file, opts) => {
        if (state.attempts && path.basename(String(file)).startsWith('deployments-status.json.'))
          throw Error('status cleanup failed');
        return remove(file, opts);
      });
    else
      jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (state.attempts && path.basename(String(to)) === 'deployments-status.json')
          throw Error('status rename failed');
        rename(from, to);
      });
    await expect(
      runDeployments(
        [target],
        'deploy',
        { network: chain.network, output: root, typeId: true, id: plan.contractId },
        hash('17'),
        new Set(),
        true,
      ),
    ).rejects.toMatchObject({
      message: expect.stringContaining(replaced ? 'published deployment records' : 'failed to save'),
      details: {
        counts: { deployed: replaced ? 1 : 0, failed: replaced ? 0 : 1 },
        releases: [{ status: 'confirmed', txHash: plan.txHash, usable: replaced }],
        ...(replaced ? { cleanupErrors: [expect.stringContaining('status cleanup failed')] } : {}),
      },
    });
    const disk = new Workspace(root);
    expect(disk.summary(disk.entries(chain.network)[0]).usable).toBe(replaced);
    expect(state.attempts).toBe(1);
  });

  it('withdraws a managed Type ID spent during preparation and retains the original error', async () => {
    const { chain, tool, state, plan, run } = await managed(true);
    tool.mockImplementationOnce(async (_, cb) => {
      state.spent = true;
      return cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool);
    });
    await expect(run()).rejects.toThrow(/live|spent|dead|unavailable/i);
    expect(new Workspace(root).scripts.testnet['counter.bc']).toBeUndefined();
    expect(state.attempts).toBe(1);
  });

  it.each([false, true])(
    'blocks an unbound TOML before preparing the first managed deployment (empty record %s)',
    async (empty) => {
      const { chain, file, tool, ws } = await managed();
      const second = path.join(root, 'new.bc');
      fs.writeFileSync(second, 'new');
      if (empty) {
        const { network, genesisHash, instanceHash } = chain;
        ws.journal.contracts.push({
          network,
          genesisHash,
          instanceHash,
          managed: false,
          id: 'new.bc',
          exportKey: 'new.bc',
          file: '',
          versions: [],
        });
        ws.save();
      }
      const dir = path.join(root, chain.network, 'new.bc');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'deployment.toml'), 'unbound');
      await expect(
        runDeployments([file, second], 'deploy', { network: chain.network, output: root }, hash('17'), new Set(), true),
      ).rejects.toThrow('without a prior binding');
      expect(tool).not.toHaveBeenCalled();
    },
  );

  it('checks older managed receipts before preparing the first batch item', async () => {
    const { ws, chain, file, state, tool } = await managed(true);
    const entry = ws.entries(chain.network)[0];
    const first = path.join(root, 'a.bc');
    fs.writeFileSync(first, 'new');
    fs.writeFileSync(
      path.join(root, chain.network, entry.exportKey, 'migrations', '2020-01-01-000000.json'),
      JSON.stringify({ cell_recipes: [{ ...entry.versions[0].receipt, type_id: hash('19') }], dep_group_recipes: [] }),
    );
    const attempts = state.attempts;
    await expect(
      runDeployments(
        [first, file],
        'deploy',
        { network: chain.network, output: root, typeId: true },
        hash('17'),
        new Set(),
        true,
      ),
    ).rejects.toThrow('Conflicting migration');
    expect(tool).not.toHaveBeenCalled();
    expect(state.attempts).toBe(attempts);
  });

  it('requires the pending rename build but ignores a replay of the current transaction', async () => {
    const { ws, chain, plan, signature, run } = await managed(true);
    const entry = ws.entries(chain.network)[0];
    const pending = { ...plan, artifact: { ...plan.artifact, file: 'dist/missing-rename.bc' } };
    entry.pending = { plan: pending, signature, attempts: 1 };
    expect(missingManagedBuild([entry])).toBe(false);
    expect(ws.summary(entry).pendingArtifact).toBeUndefined();
    pending.txHash = hash('37');
    expect(ws.summary(entry).pendingArtifact).toBe(pending.artifact.file);
    ws.save();
    const fresh = path.join(root, 'new.bc');
    fs.writeFileSync(fresh, 'new');
    await expect(run(hash('17'), false, fresh)).rejects.toThrow('missing or unbound');
  });

  it('diagnoses a plain deployment that appeared during the Type ID prompt', async () => {
    const { chain, file } = await managed();
    await expect(
      runDeployments(
        [file],
        'deploy',
        { network: chain.network, output: root, typeId: true, firstOnly: true },
        hash('17'),
        new Set(),
        true,
      ),
    ).rejects.toThrow('history changed');
  });

  it.each([true, false])('keeps directory status guidance for Type ID %s', async (typeId) => {
    const { ws, chain } = await managed(typeId);
    ws.entries(chain.network)[0].managed = false;
    ws.save();
    await contractRecords('status', 'counter', { network: chain.network, output: root });
    expect(logger.info).toHaveBeenLastCalledWith(
      expect.arrayContaining([
        expect.stringContaining('offckb deploy --target <artifact>' + (typeId ? ' --type-id' : '') + ' with'),
        expect.stringContaining('dedicated Testnet key'),
      ]),
    );
  });

  it.each([true, false])('retains completed releases on cleanup failure (primary failure %s)', async (fail) => {
    const { chain, plan, tool, file } = await managed(true);
    tool.mockImplementationOnce(async (_, cb) =>
      cb({ ...chain, identity: plan.plugin } as unknown as toolModule.DeployTool),
    );
    const second = path.join(root, 'new.bc');
    fs.writeFileSync(second, 'new');
    const unlink = fs.unlinkSync;
    const remove = fs.rmSync;
    jest.spyOn(fs, 'unlinkSync').mockImplementation((p) => {
      if (String(p).endsWith('.offckb-deploy.lock')) throw Error('release denied');
      unlink(p);
    });
    jest.spyOn(fs, 'rmSync').mockImplementation((p, opts) => {
      if (String(p).includes('.offckb-deploy.lock.')) throw Error('cleanup denied');
      return remove(p, opts);
    });
    const attempt = runDeployments(
      fail ? [file, second] : [file],
      'deploy',
      { network: chain.network, output: root, typeId: true },
      hash('17'),
      new Set(),
      true,
    );
    await expect(attempt).rejects.toMatchObject({
      message: expect.stringContaining(fail ? 'reached generator' : 'output lock cleanup failed'),
      details: {
        counts: { unchanged: 1, failed: fail ? 1 : 0 },
        releases: [{ id: 'counter', txHash: plan.txHash }],
        cleanupErrors: ['Output lock: release denied', 'Temporary lock: cleanup denied'],
      },
    });
  });

  it('checks the plain control lock and newly spent Cells before signing', async () => {
    const { run, tool, state } = await managed();
    await expect(run(hash('23'))).rejects.toThrow('does not control');
    state.spent = true;
    await expect(run()).rejects.toThrow('contract deploy');
    expect(tool).not.toHaveBeenCalled();
    expect(state.attempts).toBe(1);
  });

  it('cannot turn first-deployment consent into an upgrade', async () => {
    const { run, tool } = await managed(true);
    request.mockClear();
    await expect(run(hash('17'), true)).rejects.toThrow('history changed');
    expect(request).not.toHaveBeenCalled();
    expect(tool).not.toHaveBeenCalled();
  });

  it('checks legacy basename history independently of a managed path', async () => {
    const { run, ws } = await managed(true);
    ws.scripts.testnet['renamed.bc'] = ws.scripts.testnet['counter.bc'];
    ws.save();
    await expect(run()).rejects.toThrow(/legacy deployment.*contract status.*contract upgrade.*--id .*counter/);
  });

  it('disambiguates an explicit managed rename from a withdrawn basename', async () => {
    const { chain, ws, run, plan, file } = await managed(true);
    ws.withdrawnScripts(chain.network)['renamed.bc'] = legacyScript(plan, hash('aa'));
    ws.save();
    await expect(run()).rejects.toThrow('withdrawn legacy export');
    await expect(
      runDeployments([file], 'upgrade', { network: chain.network, id: 'counter', output: root }, hash('17'), new Set()),
    ).rejects.toThrow('reached generator');
    expect(new Workspace(root).hasWithdrawnName(chain.network, 'renamed.bc')).toBe(true);
  });

  it.each([false, true])(
    'verifies a spent plain legacy receipt before retiring a withdrawn case alias (mismatch %s)',
    async (mismatch) => {
      const { chain, ws, run, state, plan, tool, signature } = await managed();
      jest.spyOn(Workspace.prototype, 'nameKey').mockImplementation((name) => name.toLowerCase());
      const target = path.join(root, plan.name);
      fs.writeFileSync(target, 'test artifact');
      fs.unlinkSync(path.join(root, chain.network, plan.name, 'deployment.toml'));
      ws.journal.contracts = [];
      ws.scripts.testnet = {};
      ws.withdrawnScripts(chain.network)['COUNTER.BC'] = legacyScript(plan, mismatch ? hash('aa') : plan.txHash);
      ws.save();
      state.spent = true;
      const attempt = () => run(hash('17'), false, target);
      if (mismatch) {
        await expect(attempt()).rejects.toThrow('withdrawn legacy export');
        expect(tool).not.toHaveBeenCalled();
      } else {
        await expect(attempt()).rejects.toThrow('reached generator');
        expect(new Workspace(root).hasWithdrawnName(chain.network, plan.name)).toBe(true);
        tool.mockResolvedValueOnce({ plan, signature });
        jest.spyOn(releaseModule, 'publish').mockRejectedValueOnce(new Error('reached publish'));
        await expect(attempt()).rejects.toThrow('reached publish');
      }
      const disk = new Workspace(root);
      expect(disk.hasWithdrawnName(chain.network, plan.name)).toBe(mismatch);
      if (!mismatch) expect(disk.entries(chain.network)[0].unavailable).toBe('cell_spent');
    },
  );

  it('normalizes competing legacy script keys on case-insensitive volumes', async () => {
    const { run, ws } = await managed(true);
    jest.spyOn(Workspace.prototype, 'nameKey').mockImplementation((name) => name.toLowerCase());
    ws.scripts.testnet['RENAMED.BC'] = ws.scripts.testnet['counter.bc'];
    ws.save();
    await expect(run()).rejects.toThrow('legacy deployment');
  });

  it('does not mistake the bound export for a legacy receipt after a case-only rename', async () => {
    const { run, ws } = await managed(true);
    const file = path.join(root, 'COUNTER.bc');
    fs.writeFileSync(file, 'test artifact');
    ws.rebind(ws.entries(Network.testnet)[0], path.relative(process.cwd(), file).split(path.sep).join('/'));
    jest.spyOn(Workspace.prototype, 'nameKey').mockImplementation((name) => name.toLowerCase());
    await expect(run(hash('17'), false, file)).rejects.toThrow('reached generator');
  });

  it('ignores a withdrawn path before the active owner but blocks fresh Type IDs', async () => {
    const { run, ws } = await managed(true);
    const stale = structuredClone(ws.entries(Network.testnet)[0]);
    stale.id = 'old';
    stale.exportKey = 'old.bc';
    stale.artifactWithdrawn = true;
    stale.ownershipWithdrawn = true;
    stale.versions = [];
    ws.journal.contracts.unshift(stale);
    ws.save();
    const added = path.join(root, 'new.bc');
    fs.writeFileSync(added, 'new');
    await expect(run(hash('17'), false, added)).rejects.toThrow('missing or unbound');
    await expect(run()).rejects.toThrow('reached generator');
  });

  it('does not count directories as bound builds', async () => {
    const { run, file } = await managed(true);
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    await expect(run(hash('17'), false, path.join(root, 'new.bc'))).rejects.toThrow('missing or unbound');
  });

  it('reports the unsent transaction after journal rename even if temporary file cleanup fails', async () => {
    const { chain, plan, signature, state } = await fixture();
    const ws = new Workspace(root);
    const remove = fs.rmSync;
    jest.spyOn(fs, 'rmSync').mockImplementation((file, opts) => {
      if (String(file).startsWith(ws.file('deployments.json.'))) throw new Error('cleanup interrupted');
      return remove(file, opts);
    });
    const progress = {};
    await expect(publish(ws, chain, plan, signature, true, false, progress)).rejects.toThrow('did not broadcast it');
    expect(new Workspace(root).entries(chain.network)[0].pending?.plan.txHash).toBe(plan.txHash);
    expect(progress).toEqual({ status: 'unsent', txHash: plan.txHash });
    expect(state.attempts).toBe(0);
  });

  it('labels an initial artifact as pending until confirmation and keeps the export key', async () => {
    const { chain, plan, state } = await pendingFixture();
    jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
    const status = () => contractRecords('status', plan.contractId, { network: chain.network, output: root });
    await status();
    expect(logger.info).toHaveBeenLastCalledWith(
      expect.arrayContaining(['  Export key: "counter.bc"', '  Pending artifact: "dist/counter.bc"']),
    );
    expect(logger.info).not.toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.stringContaining('Current artifact')]),
    );
    state.committed = true;
    await status();
    expect(logger.info).toHaveBeenLastCalledWith(expect.arrayContaining(['  Current artifact: "dist/counter.bc"']));
    expect(logger.info).not.toHaveBeenLastCalledWith(
      expect.arrayContaining([expect.stringContaining('Pending artifact')]),
    );
  });

  it('shows the current and pending bindings separately without exposing the signing package', async () => {
    const { chain, ws, plan, signature, state } = await managed(true);
    const entry = ws.entries(chain.network)[0];
    entry.file = 'dist/original.bc';
    const pending = { ...plan, txHash: hash('99'), artifact: { ...plan.artifact, file: 'dist/counter.bc' } };
    entry.pending = { plan: pending, signature, attempts: 1 };
    state.committed = false;
    ws.save();
    jest.spyOn(chainModule, 'deploymentChain').mockResolvedValue(chain);
    await contractRecords('status', plan.contractId, { network: chain.network, output: root });
    expect(logger.info).toHaveBeenLastCalledWith(
      expect.arrayContaining(['  Current artifact: "dist/original.bc"', '  Pending artifact: "dist/counter.bc"']),
    );
    const record = jest.mocked(logger.result).mock.calls.at(-1)![0].records as Record<string, unknown>[];
    expect(record[0]).toMatchObject({ artifact: 'dist/original.bc', pendingArtifact: pending.artifact.file });
    expect(record[0]).not.toHaveProperty('pending');
  });

  it('reports a durable unsent intent when projection fails after journal replacement', async () => {
    const { chain, plan, signature, state } = await fixture();
    const ws = new Workspace(root);
    fs.mkdirSync(ws.file('scripts.json'));
    const progress = {};
    await expect(publish(ws, chain, plan, signature, true, false, progress)).rejects.toThrow(
      'did not broadcast it. Run offckb contract status',
    );
    expect(state.attempts).toBe(0);
    expect(progress).toEqual({ status: 'unsent', txHash: plan.txHash });
    expect(JSON.parse(fs.readFileSync(ws.file('deployments.json'), 'utf8')).contracts[0].pending.plan.txHash).toBe(
      plan.txHash,
    );
  });

  it.each(['before', 'uncertain', 'pending', 'confirmed'])(
    'tracks the submission boundary on %s failures',
    async (stage) => {
      const { chain, plan, signature, state } = await fixture();
      const ws = new Workspace(root);
      const save = ws.save.bind(ws);
      jest.spyOn(ws, 'save').mockImplementation((opts) => {
        if (stage === 'before' || (stage === 'confirmed' && opts?.promotion)) throw new Error('disk failure');
        return save(opts);
      });
      const rpcCall = request.getMockImplementation()!;
      request.mockImplementation(async (url, method, params) => {
        if (stage === 'pending' && method === 'get_transaction' && state.attempts) throw new Error('RPC interrupted');
        return rpcCall(url, method, params);
      });
      state.failSend = stage === 'uncertain';
      const progress = {};
      await expect(publish(ws, chain, plan, signature, true, false, progress)).rejects.toThrow(
        stage === 'uncertain' || stage === 'pending' ? 'Deployment pending' : 'disk failure',
      );
      expect(state.attempts).toBe(stage === 'before' ? 0 : 1);
      expect(progress).toEqual(stage === 'before' ? {} : { status: stage, txHash: plan.txHash });
    },
  );
});
