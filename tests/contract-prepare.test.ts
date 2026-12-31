import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { Network } from '../src/type/base';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as rpc } from '@ckb-ccc/core/advanced';
import { deployerAccount } from '../src/cfg/account';
import { verifyDevnet, withDeployTool } from '../src/deploy/ckb-cli';
import { prepareContract, selectContract } from '../src/deploy/prepare';
import { verifyPrepared } from '../src/deploy/verify-prepared';
import { MAINNET_GENESIS_HASH, TESTNET_GENESIS_HASH, TYPE_ID_SCRIPT } from '../src/scripts/const';
import { callJsonRpc } from '../src/util/json-rpc';
import { getNativeRegistration, acquirePlugin } from '../src/plugins/store';
import { catalogEntry } from '../src/plugins/catalog';

jest.mock('../src/util/json-rpc', () => ({ callJsonRpc: jest.fn() }));
jest.mock('../src/plugins/store', () => ({ getNativeRegistration: jest.fn(), acquirePlugin: jest.fn() }));

const hash = (byte: string): `0x${string}` => `0x${byte.repeat(32)}`;
const url = 'http://127.0.0.1:8114';
const devnet = {
  rpcUrl: url,
  kind: 'pure-devnet',
  genesisHash: hash('aa'),
  systemScriptsFile: null,
  addressPrefix: 'ckt',
  systemScriptsVersion: 1,
  proxyUrl: url,
} as const;
const lock = ccc.Script.from(deployerAccount.lockScript);
const dependency = ccc.CellDep.from({ outPoint: { txHash: hash('ee'), index: 0 }, depType: 'depGroup' });
const bytes = Buffer.from('contract');
const mockRpc = jest.mocked(callJsonRpc);
let root: string;
beforeEach(() => {
  jest.resetAllMocks();
  root = fs.mkdtempSync(path.join(process.cwd(), 'prepare test '));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe('Devnet and plugin preconditions', () => {
  it.each([
    { kind: 'fork-of-testnet' as const },
    { kind: 'unknown' as const },
    { genesisHash: TESTNET_GENESIS_HASH },
    { genesisHash: MAINNET_GENESIS_HASH },
    { rpcUrl: 'http://example.org' },
    { rpcUrl: 'http://localhost@example.org:8114' },
    { rpcUrl: 'http://user:pass@localhost:8114' },
  ])('rejects %j before RPC', async (override) => {
    await expect(verifyDevnet({ ...devnet, ...override })).rejects.toThrow(/Devnet/);
    expect(mockRpc).not.toHaveBeenCalled();
  });

  const responses = {
    get_block_hash: devnet.genesisHash,
    get_blockchain_info: { chain: 'ckb_dev' },
    get_consensus: { permanent_difficulty_in_dummy: true },
    get_indexer_tip: { block_number: '0x10' },
    get_tip_block_number: '0x11',
  };
  it('checks local list-hashes against the live RPC and tolerates a one-block lag', async () => {
    mockRpc.mockImplementation(async (_, method) => responses[method as keyof typeof responses]);
    await expect(verifyDevnet(devnet)).resolves.toBe(devnet.genesisHash);
    expect(mockRpc).toHaveBeenCalledWith(url, 'get_block_hash', ['0x0'], 5000);
  });
  it.each([
    { get_block_hash: hash('bb') },
    { get_blockchain_info: { chain: 'ckb_testnet' } },
    { get_consensus: {} },
    { get_indexer_tip: null },
    { get_tip_block_number: '0x12' },
    { get_tip_block_number: true },
  ])('rejects mismatched or unready RPC %j', async (override) => {
    const result = { ...responses, ...override };
    mockRpc.mockImplementation(async (_, method) => result[method as keyof typeof result]);
    await expect(verifyDevnet(devnet)).rejects.toThrow(/Devnet/);
  });

  it('rejects a local install with the official name and version before acquiring a lease', async () => {
    const tool = catalogEntry('ckb-cli')!.install;
    jest.mocked(getNativeRegistration).mockReturnValue({
      binary: {
        source: { kind: 'descriptor', id: tool.name, requested: '.', resolved: '.' },
        version: tool.version!,
        binName: 'ckb-cli',
        path: root,
      },
      permissions: ['devnet-read'],
    });
    await expect(withDeployTool(new Set(), jest.fn())).rejects.toThrow('official ckb-cli catalog');
    expect(acquirePlugin).not.toHaveBeenCalled();
  });

  it.each(['digest', 'version', 'execution'])('refuses changed %s and releases the lease', async (change) => {
    const tool = catalogEntry('ckb-cli')!.install;
    const entry = path.join(root, 'ckb-cli');
    fs.writeFileSync(entry, 'changed');
    const release = jest.fn();
    jest.mocked(getNativeRegistration).mockReturnValue({
      binary: {
        source: { kind: 'catalog', id: tool.name, requested: 'ckb-cli', resolved: 'ckb-cli' },
        version: tool.version!,
        binName: 'ckb-cli',
        path: entry,
        binarySha256: createHash('sha256')
          .update(change === 'digest' ? 'before' : 'changed')
          .digest('hex'),
      },
      permissions: ['devnet-read'],
    });
    jest.mocked(acquirePlugin).mockReturnValue({
      plugin: {
        ...tool,
        kind: 'binary',
        description: 'ckb-cli',
        entry,
        directory: root,
        permissions: ['devnet-read'],
        version: change === 'version' ? '3.0.0' : tool.version!,
        execution: change === 'execution' ? undefined : tool.execution,
      },
      mode: 'trusted',
      release,
      readPaths: [],
    });
    const use = jest.fn();
    await expect(withDeployTool(new Set(), use)).rejects.toThrow('Unverified ckb-cli');
    expect(release).toHaveBeenCalledTimes(1);
    expect(use).not.toHaveBeenCalled();
  });
});

describe('artifact and migration selection', () => {
  function fixture() {
    const artifact = path.join(root, 'my counter.bc');
    const dir = path.join(root, 'devnet', path.basename(artifact), 'migrations');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(artifact, bytes);
    const record = {
      name: 'my counter.bc',
      tx_hash: hash('12'),
      index: 0,
      occupied_capacity: 100000000,
      data_hash: hash('34'),
      type_id: hash('56'),
    };
    function write(file: string, receipt: object) {
      const name = path.join(dir, file);
      fs.writeFileSync(name, JSON.stringify({ cell_recipes: [receipt], dep_group_recipes: [] }));
      return name;
    }
    return { artifact, record, write };
  }
  it('keeps the basename including extension and rejects unsupported actions, networks and artifacts', () => {
    const { artifact } = fixture();
    expect(selectContract('deploy', artifact, { output: root })).toMatchObject({
      name: 'my counter.bc',
      typeId: false,
      bytes,
    });
    expect(() => selectContract('upgrade', artifact, { output: root })).toThrow('No Devnet Type ID');
    expect(() => selectContract('deploy', artifact, { migration: artifact })).toThrow('requires prepare upgrade');
    expect(() => selectContract('deploy', artifact, { network: 'testnet' })).toThrow('pure Devnet');
    expect(() => selectContract('send', artifact, {})).toThrow('Expected prepare');
    expect(() => selectContract('deploy', root, {})).toThrow('directory');
    fs.truncateSync(artifact, 0);
    expect(() => selectContract('deploy', artifact, {})).toThrow('non-empty');
    fs.truncateSync(artifact, 500 * 1024 + 1);
    expect(() => selectContract('deploy', artifact, {})).toThrow('500 KiB');
  });
  it('does not infer a new first deployment or change identity when a plain deploy shadows a Type ID', () => {
    const { artifact, record, write } = fixture();
    const migration = write('2025-01-01-000000.json', record);
    expect(() => selectContract('deploy', artifact, { output: root })).toThrow('already exists');
    expect(selectContract('upgrade', artifact, { output: root }).receipt).toEqual(record);
    write('2025-02-01-000000.json', { ...record, type_id: undefined });
    for (const action of ['deploy', 'upgrade']) {
      expect(() => selectContract(action, artifact, { output: root })).toThrow('Ambiguous');
    }
    expect(selectContract('upgrade', artifact, { migration }).receipt).toEqual(record);
  });
  it('accepts a plain migration history with both null and omitted type IDs', () => {
    const { artifact, record, write } = fixture();
    write('2025-01-01-000000.json', { ...record, type_id: null });
    write('2025-01-02-000000.json', { ...record, type_id: undefined, tx_hash: hash('89') });
    expect(selectContract('deploy', artifact, { output: root }).typeId).toBe(false);
    expect(() => selectContract('upgrade', artifact, { output: root })).toThrow('requires a Type ID');
  });
  it('requires explicit disambiguation for non-standard filenames, invalid receipts and distinct Type IDs', () => {
    const { artifact, record, write } = fixture();
    const choose = () => selectContract('upgrade', artifact, { output: root });
    write('2025-01-01-000000.json', { ...record, type_id: undefined });
    expect(choose).toThrow('requires a Type ID');
    expect(() => selectContract('deploy', artifact, { output: root, typeId: true })).toThrow('plain deployment');
    expect(selectContract('deploy', artifact, { output: root }).typeId).toBe(false);
    write('2025-01-01-000000.json', { ...record, index: -1 });
    expect(choose).toThrow('single code Cell');
    write('2025-01-01-000000.json', record);
    write('2025-01-02-000000.json', { ...record, type_id: hash('88') });
    expect(choose).toThrow('Ambiguous');
    write('2025-01-02-000000.json', record);
    write('z.json', record);
    expect(choose).toThrow('Ambiguous');
  });
  it('stops before generation if the previous outpoint is dead or has the wrong Type ID', async () => {
    const { artifact, record, write } = fixture();
    const migration = write('old.json', record);
    const selected = selectContract('upgrade', artifact, { migration });
    const generate = jest.fn();
    const tool = {
      rpcUrl: url,
      generate,
      directory: root,
      scripts: {},
      network: Network.devnet,
      instanceHash: devnet.genesisHash,
      genesisHash: devnet.genesisHash,
      identity: { version: '2.0.0', binarySha256: '' },
    };
    mockRpc.mockResolvedValueOnce({ status: 'dead' }).mockResolvedValueOnce(transactionFixture().live);
    await expect(prepareContract(tool, selected)).rejects.toThrow('not live');
    await expect(prepareContract(tool, selected)).rejects.toThrow('does not match');
    expect(generate).not.toHaveBeenCalled();
  });
});

function transactionFixture(typeId = true) {
  const input = ccc.CellInput.from({ previousOutput: { index: 0, txHash: hash('ab') } });
  const type = typeId ? ccc.Script.from({ ...TYPE_ID_SCRIPT.script, args: ccc.hashTypeId(input, 0) }) : undefined;
  const tx = ccc.Transaction.from({
    inputs: [input],
    cellDeps: [dependency],
    outputs: [
      { lock, type },
      { lock, capacity: BigInt('10000000000') },
    ],
    outputsData: [ccc.hexFrom(bytes), '0x'],
    witnesses: [ccc.hexFrom(ccc.WitnessArgs.from({ lock: '0x' + '00'.repeat(65) }).toBytes())],
  });
  const raw = rpc.transactionFrom(tx);
  const cell_tx = { ...raw, outputs: raw.outputs.map((o) => ({ ...o, type: o.type ?? null })) };
  const info = { cell_tx, cell_tx_signatures: {}, dep_group_tx: null, dep_group_tx_signatures: {} };
  const expected = { rpcUrl: url, lock, dependency, bytes, typeId };
  const capacity = tx.outputs[0].capacity + tx.outputs[1].capacity + tx.estimateFee(1000);
  const live = {
    status: 'live',
    cell: {
      output: rpc.cellOutputFrom(ccc.CellOutput.from({ lock, capacity })),
      data: { hash: hash('00'), content: '0x' },
    },
  };
  return { tx, info, expected, live };
}

describe('independent transaction verification', () => {
  it.each([true, false])(
    'recomputes the hash, type and fee from the transaction and live inputs, typeId=%s',
    async (typed) => {
      const { tx, info, expected, live } = transactionFixture(typed);
      mockRpc.mockResolvedValue(live);
      await expect(verifyPrepared({ ...info, new_recipe: { fee: 0 } }, expected)).resolves.toMatchObject({
        txHash: tx.hash(),
        typeId: tx.outputs[0].type?.hash() ?? null,
        fee: tx.estimateFee(1000).toString(),
        minimumCapacity: tx.outputs[0].capacity.toString(),
      });
      expect(mockRpc).toHaveBeenCalledWith(url, 'get_live_cell', [info.cell_tx.inputs[0].previous_output, true], 5000);
    },
  );
  type Fixture = ReturnType<typeof transactionFixture>;
  const changes: [string, (fixture: Fixture) => void, RegExp][] = [
    [
      'already signed',
      ({ info }) => {
        info.cell_tx_signatures = { key: [] };
      },
      /unsigned/,
    ],
    [
      'malformed map',
      ({ info }) => {
        info.cell_tx_signatures = [];
      },
      /unsigned/,
    ],
    [
      'unsigned witness',
      ({ info }) => {
        info.cell_tx.witnesses[0] = '0x';
      },
      /witnesses/,
    ],
    [
      'extra output',
      ({ info }) => {
        info.cell_tx.outputs.push(info.cell_tx.outputs[1]);
      },
      /shape/,
    ],
    [
      'extra input',
      ({ info }) => {
        info.cell_tx.inputs.push(info.cell_tx.inputs[0]);
      },
      /Duplicate/,
    ],
    [
      'dependency',
      ({ info }) => {
        info.cell_tx.cell_deps[0].out_point.tx_hash = hash('cc');
      },
      /dependency/,
    ],
    [
      'code',
      ({ info }) => {
        info.cell_tx.outputs_data[0] = '0x00';
      },
      /code/,
    ],
    [
      'capacity',
      ({ info }) => {
        info.cell_tx.outputs[0].capacity = '0x0';
      },
      /capacity|shape/,
    ],
    [
      'owner',
      ({ info }) => {
        info.cell_tx.outputs[0].lock.args = `0x${'22'.repeat(20)}`;
      },
      /lock/,
    ],
    [
      'Type ID',
      ({ info }) => {
        info.cell_tx.outputs[0].type!.args = hash('22');
      },
      /Type ID/,
    ],
    [
      'change',
      ({ info }) => {
        info.cell_tx.outputs[1].lock.args = hash('22');
      },
      /change/,
    ],
    [
      'fee',
      ({ info }) => {
        info.cell_tx.outputs[1].capacity = '0x174876e800';
      },
      /fee/,
    ],
    [
      'spent',
      ({ live }) => {
        live.status = 'dead';
      },
      /not live/,
    ],
    [
      'data hash',
      ({ live }) => {
        live.cell.data.hash = hash('ff');
      },
      /hash mismatch/,
    ],
    [
      'malformed capacity',
      ({ live }) => {
        live.cell.output.capacity = '0x0';
      },
      /Invalid live Cell output/,
    ],
    [
      'funding lock',
      ({ live }) => {
        live.cell.output.lock.args = hash('dd');
      },
      /input owner/,
    ],
    [
      'nonempty funding',
      ({ live }) => {
        live.cell.data = { content: '0xab', hash: ccc.hashCkb('0xab') };
      },
      /plain CKB/,
    ],
  ];
  it.each(changes)('rejects invalid %s', async (_, mutate, message) => {
    const fixture = transactionFixture();
    mutate(fixture);
    mockRpc.mockResolvedValue(fixture.live);
    await expect(verifyPrepared(fixture.info, fixture.expected)).rejects.toThrow(message);
  });
});
