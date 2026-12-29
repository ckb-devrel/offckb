import fs from 'fs';
import os from 'os';
import path from 'path';
import { ccc } from '@ckb-ccc/core';
import { MAINNET_SYSTEM_SCRIPTS, TESTNET_SYSTEM_SCRIPTS } from '../src/scripts/public';
import { TESTNET_GENESIS_HASH } from '../src/scripts/const';

// A testnet fork: genesis cells come from list-hashes, the rest from the static record.
const DEVNET_DAO_TX_HASH = `0x${'ab'.repeat(32)}`;
const FORK_LIST_HASHES = `
[ckb_testnet]
spec_hash = "0x${'01'.repeat(32)}"
genesis = "${TESTNET_GENESIS_HASH}"
cellbase = "${DEVNET_DAO_TX_HASH}"
dep_groups = []

[[ckb_testnet.system_cells]]
path = "Bundled(specs/cells/dao)"
tx_hash = "${DEVNET_DAO_TX_HASH}"
index = 2
data_hash = "0x${'02'.repeat(32)}"
type_hash = "0x${'03'.repeat(32)}"
`;

// A custom devnet: no static record applies, so only its genesis cells resolve.
const CUSTOM_LIST_HASHES = FORK_LIST_HASHES.replace(TESTNET_GENESIS_HASH, `0x${'04'.repeat(32)}`);

const mockGetDevnetListHashes = jest.fn();
jest.mock('../src/util/list-hashes', () => ({
  getDevnetListHashes: () => mockGetDevnetListHashes(),
}));

const toJson = (value: unknown) => JSON.parse(JSON.stringify(value));

describe('system-scripts command', () => {
  let directory: string;
  let output: string;
  let stdout: string;
  let stderr: string;

  // Commander keeps parsed option values on its shared program, so load a fresh
  // CLI per run; otherwise one run's --output would leak into the next.
  const run = async (...args: string[]) => {
    jest.resetModules();
    const { logger } = await import('../src/util/logger');
    jest.spyOn(logger, 'info').mockImplementation((text) => void (stdout += `${text}\n`));
    jest.spyOn(logger, 'success').mockImplementation((text) => void (stdout += `${text}\n`));
    jest.spyOn(logger, 'error').mockImplementation((text) => void (stderr += `${text}\n`));
    const { runCli } = await import('../src/cli');
    await runCli(['node', 'offckb', 'system-scripts', ...args]);
  };
  const readOutput = () => JSON.parse(fs.readFileSync(output, 'utf-8'));

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb-system-scripts-'));
    output = path.join(directory, 'nested', 'scripts.json');
    stdout = '';
    stderr = '';
    mockGetDevnetListHashes.mockReset().mockReturnValue(FORK_LIST_HASHES);
    // Commander reports invalid option values directly on stderr, and the
    // command writes JSON directly to stdout.
    jest.spyOn(process.stdout, 'write').mockImplementation((text) => {
      stdout += String(text);
      return true;
    });
    jest.spyOn(process.stderr, 'write').mockImplementation((text) => {
      stderr += String(text);
      return true;
    });
    process.exitCode = undefined;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    process.exitCode = undefined;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('keeps the all-networks file for a bare --output', async () => {
    await run('-o', output);

    const scripts = readOutput();
    expect(Object.keys(scripts)).toEqual(['devnet', 'testnet', 'mainnet']);
    expect(scripts.devnet.dao.script.cellDeps[0].cellDep.outPoint.txHash).toBe(DEVNET_DAO_TX_HASH);
    expect(scripts.testnet).toEqual(toJson(TESTNET_SYSTEM_SCRIPTS));
    expect(scripts.mainnet).toEqual(toJson(MAINNET_SYSTEM_SCRIPTS));
  });

  it.each([
    ['testnet', TESTNET_SYSTEM_SCRIPTS],
    ['mainnet', MAINNET_SYSTEM_SCRIPTS],
  ])('writes only the %s record when --network is given', async (network, expected) => {
    await run('--network', network, '-o', output);
    expect(readOutput()).toEqual(toJson(expected));
  });

  it.each([
    ['--network devnet', ['--network', 'devnet']],
    ['--export-style system', ['--export-style', 'system']],
    ['both options', ['--network', 'devnet', '--export-style', 'system']],
  ])('writes only the devnet record for %s', async (_name, args) => {
    await run(...args, '-o', output);

    const scripts = readOutput();
    expect(scripts.devnet).toBeUndefined();
    expect(scripts.dao.script.cellDeps[0].cellDep.outPoint.txHash).toBe(DEVNET_DAO_TX_HASH);
  });

  it.each([
    ['an explicit devnet', ['--network', 'devnet']],
    ['the default network', []],
  ])('writes CCC known scripts that a CCC client accepts for %s', async (_name, args) => {
    await run(...args, '--export-style', 'ccc', '-o', output);

    const client = new ccc.ClientPublicTestnet({ url: 'http://127.0.0.1:8114', scripts: readOutput() });
    const dao = await client.getKnownScript(ccc.KnownScript.NervosDao);
    expect(dao.cellDeps[0].cellDep.outPoint.txHash).toBe(DEVNET_DAO_TX_HASH);
  });

  it('writes the Lumos config of the selected network', async () => {
    await run('--network', 'mainnet', '--export-style', 'lumos', '-o', output);

    const config = readOutput();
    expect(config.PREFIX).toBe('ckb');
    expect(config.SCRIPTS.DAO.CODE_HASH).toBe(MAINNET_SYSTEM_SCRIPTS.dao!.script.codeHash);
  });

  it.each(['ccc', 'lumos'])('prints the same plain JSON to stdout as it writes to a file for %s', async (style) => {
    await run('--network', 'testnet', '--export-style', style);
    const printed = JSON.parse(stdout);

    await run('--network', 'testnet', '--export-style', style, '-o', output);
    expect(printed).toEqual(readOutput());
  });

  it('returns the scripts in the single result line in --json mode', async () => {
    await run('--network', 'testnet', '--export-style', 'ccc', '--json');

    const result = JSON.parse(stdout);
    expect(result).toMatchObject({ ok: true, command: 'system-scripts', network: 'testnet', exportStyle: 'ccc' });
    expect(result.scripts.NervosDao.codeHash).toBe(TESTNET_SYSTEM_SCRIPTS.dao!.script.codeHash);
  });

  it('leaves out scripts that a custom devnet does not have', async () => {
    mockGetDevnetListHashes.mockReturnValue(CUSTOM_LIST_HASHES);

    await run('--export-style', 'ccc', '-o', output);
    expect(Object.keys(readOutput()).sort()).toEqual(['NervosDao', 'TypeId']);

    await run('--export-style', 'lumos', '-o', output);
    expect(Object.keys(readOutput().SCRIPTS)).toEqual(['DAO']);
  });

  it('keeps the readable listing as the default output', async () => {
    await run();
    expect(stdout).toContain('*** CKB DEVNET (fork of TESTNET) System Scripts ***');
  });

  it.each([
    ['--network', 'tesnet'],
    ['--export-style', 'cc'],
  ])('rejects an unknown %s value without writing a file', async (flag, value) => {
    await run(flag, value, '-o', output);

    expect(process.exitCode).toBe(1);
    expect(stderr).toContain(`'${value}' is invalid`);
    expect(fs.existsSync(output)).toBe(false);
  });

  it('preserves the prior all-network export when list-hashes is missing', async () => {
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, 'previous');
    mockGetDevnetListHashes.mockReturnValue(null);
    await run('-o', output);
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('Unable to resolve the devnet system scripts.');
    expect(fs.readFileSync(output, 'utf8')).toBe('previous');
  });

  it('fails without writing a file when the devnet scripts cannot be resolved', async () => {
    mockGetDevnetListHashes.mockReturnValue(null);
    await run('--network', 'devnet', '-o', output);

    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('Unable to resolve the devnet system scripts.');
    expect(fs.existsSync(output)).toBe(false);
  });
});
