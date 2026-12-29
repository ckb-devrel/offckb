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
import { DeployChain, verifyPublic } from '../src/deploy/chain';
import { addressForKey, approvalDigest, ownerAddress } from '../src/deploy/identity';
import { Plan, prepareContract } from '../src/deploy/prepare';
import { assemble, assertApproved, validatePlan } from '../src/deploy/sign';
import { CONFIRMATIONS, importVersion, publish, reconcile } from '../src/deploy/release';
import { nextMigration, withOutputLock, Workspace } from '../src/deploy/workspace';
import { runDeployments } from '../src/deploy/commands';

jest.mock('../src/util/json-rpc', () => ({ callJsonRpc: jest.fn() }));
jest.mock('../src/util/logger', () => ({ logger: { info: jest.fn(), warn: jest.fn(), debug: jest.fn() } }));
const request = jest.mocked(callJsonRpc);
const hash = (byte: string): ccc.Hex => `0x${byte.repeat(32)}`;
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'release fixture '));
  request.mockReset();
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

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
async function fixture(network: Network.mainnet | Network.testnet = Network.testnet) {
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
  const input = ccc.CellInput.from({ previousOutput: { txHash: hash('44'), index: 0 } });
  const type = ccc.Script.from({ ...TYPE_ID_SCRIPT.script, args: ccc.hashTypeId(input, 0) });
  const bytes = Buffer.from('test artifact');
  const tx = ccc.Transaction.from({
    inputs: [input],
    cellDeps: [dep],
    outputs: [
      { lock, type },
      { lock, capacity: BigInt('10000000000') },
    ],
    outputsData: [ccc.hexFrom(bytes), '0x'],
    witnesses: [ccc.hexFrom(ccc.WitnessArgs.from({ lock: '0x' + '00'.repeat(65) }).toBytes())],
  });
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
        expect(persisted.entries(network)[0].pending?.plan.txHash).toBe(tx.hash());
        expect(persisted.scripts[network]['counter.bc']).toBeUndefined();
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
      directory: root,
      identity: { version: '2.0.0', binarySha256: 'ab'.repeat(32) },
      generate: async () => info,
    },
    {
      id: 'counter',
      name: 'counter.bc',
      action: 'deploy',
      typeId: true,
      file: 'dist/counter.bc',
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
