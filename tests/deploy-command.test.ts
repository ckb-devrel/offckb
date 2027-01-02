import fs from 'fs';
import os from 'os';
import path from 'path';
import { Network } from '../src/type/base';
import { deployerAccount } from '../src/cfg/account';
import accountConfig from '../account/account.json';
import { ccc } from '@ckb-ccc/core';

const mockConfirm = jest.fn().mockResolvedValue(true);
const mockDeployBinaries = jest.fn();
const mockValidateMainnetForkSigning = jest.fn().mockReturnValue(undefined);

jest.mock('@inquirer/prompts', () => ({ confirm: (...args: unknown[]) => mockConfirm(...args) }));
jest.mock('../src/devnet/readiness', () => ({ warnIfForkIndexerIsBehind: jest.fn().mockResolvedValue(undefined) }));
jest.mock('../src/sdk/ckb', () => ({ CKB: jest.fn().mockImplementation(() => ({})) }));
jest.mock('../src/util/fork-safety', () => ({
  ...jest.requireActual('../src/util/fork-safety'),
  validateMainnetForkSigning: (...args: unknown[]) => mockValidateMainnetForkSigning(...args),
}));
jest.mock('../src/deploy', () => ({
  ...jest.requireActual('../src/deploy'),
  deployBinaries: (...args: unknown[]) => mockDeployBinaries(...args),
}));
jest.mock('../src/util/logger', () => ({
  logger: {
    result: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    isJsonMode: jest.fn(() => false),
  },
}));

import { Workspace } from '../src/deploy/workspace';
import { firstDeploymentMode } from '../src/deploy/mode';
import { contractQuick } from '../src/cmd/contract';
import * as fork from '../src/devnet/fork';
import * as commands from '../src/deploy/commands';
import { deploy, resolveDeployTargetPath } from '../src/cmd/deploy';
import { isBuiltInDevKey } from '../src/util/fork-safety';
import { logger } from '../src/util/logger';

const CUSTOM_KEY = '0x' + '99'.repeat(32);
const BUILTIN_KEY = deployerAccount.privkey;

function setTty(isTTY: boolean, ci?: string) {
  Object.defineProperty(process.stdin, 'isTTY', { value: isTTY, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: isTTY, configurable: true });
  if (ci === undefined) delete process.env.CI;
  else process.env.CI = ci;
}

describe('deploy command Phase 0 guardrails and filtering', () => {
  let tmpDir: string;
  const origStdinTty = process.stdin.isTTY;
  const origStdoutTty = process.stdout.isTTY;
  const origCI = process.env.CI;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb deploy cmd '));
    jest.clearAllMocks();
    mockConfirm.mockResolvedValue(true);
    mockDeployBinaries.mockResolvedValue({ releases: [] });
    mockValidateMainnetForkSigning.mockReturnValue(undefined);
    setTty(false);
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    setTty(origStdinTty, origCI);
    Object.defineProperty(process.stdin, 'isTTY', { value: origStdinTty, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: origStdoutTty, configurable: true });
  });

  it('skips the first deployment prompt while a legacy name is withdrawn', async () => {
    setTty(true);
    const ws = new Workspace(tmpDir);
    ws.withdrawnScripts(Network.devnet)['counter.bc'] = { codeHash: '0x01', hashType: 'type', cellDeps: [] };
    ws.save();
    const target = path.join(tmpDir, 'counter.bc');
    fs.writeFileSync(target, 'code');
    await expect(firstDeploymentMode(Network.devnet, tmpDir, [target], { directoryRun: true })).resolves.toBe(false);
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('does not offer first Type ID deployment for a TOML-only history', async () => {
    setTty(true);
    const target = path.join(tmpDir, 'counter.bc');
    fs.writeFileSync(target, 'code');
    const dir = path.join(tmpDir, 'devnet', 'counter.bc');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'deployment.toml'), 'prior binding');
    await expect(firstDeploymentMode(Network.devnet, tmpDir, [target], { directoryRun: true })).resolves.toBe(false);
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('rejects a fork with a managed output before interacting or touching records', async () => {
    setTty(true);
    const mock = jest.spyOn(fork, 'readForkState').mockReturnValue({} as fork.ForkState);
    try {
      const target = path.join(tmpDir, 'counter.bc');
      fs.writeFileSync(target, 'code');
      const journal = path.join(tmpDir, 'deployments.json');
      fs.writeFileSync(journal, 'do not parse');
      await expect(deploy({ network: Network.devnet, target, output: tmpDir })).rejects.toThrow('separate --output');
      expect(mockConfirm).not.toHaveBeenCalled();
      expect(mockDeployBinaries).not.toHaveBeenCalled();
      expect(fs.readFileSync(journal, 'utf8')).toBe('do not parse');
      expect(fs.readdirSync(tmpDir).sort()).toEqual(['counter.bc', 'deployments.json']);
    } finally {
      mock.mockRestore();
    }
  });

  it('isBuiltInDevKey matches by actual key value regardless of case/0x formatting', () => {
    expect(isBuiltInDevKey(BUILTIN_KEY)).toBe(true);
    expect(isBuiltInDevKey('"' + BUILTIN_KEY + '"')).toBe(true);
    expect(isBuiltInDevKey("  '" + BUILTIN_KEY.toUpperCase().replace('0X', '0x') + "'  ")).toBe(true);
    expect(isBuiltInDevKey(accountConfig[1].privkey)).toBe(true);
    expect(isBuiltInDevKey(CUSTOM_KEY)).toBe(false);
    expect(isBuiltInDevKey('not-a-key')).toBe(false);
  });

  it('cannot bypass testnet built-in key guard with quoted --privkey or privkey-file or --json mode', async () => {
    const quotedKey = '"' + BUILTIN_KEY + '"';
    await expect(deploy({ network: Network.testnet, target: './', privkey: quotedKey, yes: false })).rejects.toThrow(
      /--yes/,
    );

    const keyFile = path.join(tmpDir, 'key.txt');
    fs.writeFileSync(keyFile, "'" + BUILTIN_KEY + "'\n");
    await expect(deploy({ network: Network.testnet, target: './', privkeyFile: keyFile, yes: false })).rejects.toThrow(
      /--yes/,
    );

    // Even in a TTY, --json mode is treated as non-interactive
    setTty(true);
    (logger.isJsonMode as jest.Mock).mockReturnValueOnce(true);
    await expect(deploy({ network: Network.testnet, target: './', privkey: BUILTIN_KEY, yes: false })).rejects.toThrow(
      /--yes/,
    );
    expect(mockDeployBinaries).not.toHaveBeenCalled();
    expect(mockConfirm).not.toHaveBeenCalled();
  });

  it('warns and blocks testnet deployment with a built-in key passed via --privkey in non-interactive mode without --yes', async () => {
    await expect(
      deploy({ network: Network.testnet, target: './', privkey: BUILTIN_KEY, typeId: true }),
    ).rejects.toThrow(/--yes/);

    expect(logger.warn).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('TESTNET BUILT-IN DEV KEY RISK')]),
    );
    expect(logger.warn).toHaveBeenCalledWith(expect.arrayContaining([expect.stringContaining('Type ID')]));
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockDeployBinaries).not.toHaveBeenCalled();
  });

  it('allows testnet built-in key deployment non-interactively with explicit --yes', async () => {
    fs.writeFileSync(path.join(tmpDir, 'contract.bc'), Buffer.from([1, 2, 3]));
    await deploy({ network: Network.testnet, target: tmpDir, privkey: BUILTIN_KEY, yes: true });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('TESTNET BUILT-IN DEV KEY')]),
    );
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockDeployBinaries).toHaveBeenCalledTimes(1);
  });

  it('prompts interactively for testnet built-in key and respects confirmation outcome', async () => {
    fs.writeFileSync(path.join(tmpDir, 'contract.bc'), Buffer.from([1, 2, 3]));
    setTty(true);

    mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(false);
    await deploy({ network: Network.testnet, target: tmpDir, privkey: BUILTIN_KEY });
    expect(mockConfirm).toHaveBeenCalledWith({
      message: expect.stringContaining('public built-in key'),
    });
    expect(mockDeployBinaries).not.toHaveBeenCalled();

    mockConfirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    await deploy({ network: Network.testnet, target: tmpDir, privkey: BUILTIN_KEY });
    expect(mockDeployBinaries).toHaveBeenCalledTimes(1);

    // Log labels built-in key by its actual value, NOT "custom" just because --privkey was passed
    const infoLogs = (logger.info as jest.Mock).mock.calls.flat().join('\n');
    expect(infoLogs).toContain('Using built-in public dev private key');
  });

  it('does not apply built-in key testnet block to a genuinely custom key', async () => {
    fs.writeFileSync(path.join(tmpDir, 'contract.bc'), Buffer.from([1, 2, 3]));
    await deploy({ network: Network.testnet, target: tmpDir, privkey: CUSTOM_KEY });

    expect(logger.warn).not.toHaveBeenCalledWith(
      expect.arrayContaining([expect.stringContaining('TESTNET BUILT-IN DEV KEY RISK')]),
    );
    expect(mockConfirm).toHaveBeenCalledTimes(1); // regular confirmation prompt still runs
    expect((logger.info as jest.Mock).mock.calls.flat().join('\n')).toContain('Using custom private key');
    expect(mockDeployBinaries).toHaveBeenCalledWith(
      expect.any(String),
      expect.arrayContaining([expect.stringContaining('contract.bc')]),
      CUSTOM_KEY,
      false,
      expect.anything(),
      undefined,
    );
  });

  it('reports empty selections and optionally fails CI', async () => {
    const opts = { network: Network.devnet, target: tmpDir, yes: true };
    fs.writeFileSync(path.join(tmpDir, 'counter.bc'), 'code');
    await deploy({ ...opts, only: ['missing'] });
    expect(logger.result).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'empty', counts: expect.objectContaining({ skipped: 1, deployed: 0 }) }),
    );
    await expect(deploy({ ...opts, only: ['missing'], failOnEmpty: true })).rejects.toMatchObject({
      details: { counts: { skipped: 1 } },
    });
    expect(mockDeployBinaries).not.toHaveBeenCalled();
  });

  it('offers upgrades on first interactive deployment and respects the chosen mode', async () => {
    setTty(true);
    fs.writeFileSync(path.join(tmpDir, 'counter.bc'), 'code');
    await deploy({ network: Network.devnet, target: tmpDir, output: path.join(tmpDir, 'out') });
    expect(mockConfirm.mock.calls[0][0].message).toContain('Type ID');
    expect(mockDeployBinaries.mock.calls[0][3]).toBe(true);
  });

  it('fails a batch with unavailable results while retaining all transaction references', async () => {
    fs.writeFileSync(path.join(tmpDir, 'sample.bc'), 'code');
    const releases = [
      { id: 'one', status: 'confirmed', txHash: 'a' },
      { id: 'two', status: 'unavailable', txHash: 'b' },
      { id: 'three', status: 'pending', txHash: 'c' },
    ];
    mockDeployBinaries.mockResolvedValueOnce({ releases });
    await expect(deploy({ network: Network.devnet, target: tmpDir, yes: true })).rejects.toMatchObject({
      details: { releases, counts: { deployed: 1, failed: 1, pending: 1 } },
    });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Batch completed with unavailable results'));
    expect(logger.result).not.toHaveBeenCalled();
  });

  it('explains a missing managed binding before continuing in plain mode', async () => {
    setTty(true);
    const output = path.join(tmpDir, 'records');
    fs.mkdirSync(output);
    fs.writeFileSync(
      path.join(output, 'deployments.json'),
      JSON.stringify({
        schema: 1,
        generation: 0,
        contracts: [{ id: 'old', network: 'devnet', managed: true, exportKey: 'old.bc', file: '', versions: [] }],
      }),
    );
    fs.writeFileSync(path.join(tmpDir, 'new.bc'), 'new');
    await deploy({ network: Network.devnet, target: tmpDir, output });
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('missing or unbound'));
    expect(mockConfirm).toHaveBeenCalledTimes(1);
    expect(mockDeployBinaries.mock.calls[0][3]).toBe(false);
  });

  it('withdraws stale public exports under lock before aborting an interactive deployment', async () => {
    setTty(true);
    const output = path.join(tmpDir, 'records');
    fs.mkdirSync(output);
    fs.writeFileSync(
      path.join(output, 'deployments.json'),
      JSON.stringify({ schema: 1, generation: 1, contracts: [] }),
    );
    fs.writeFileSync(path.join(output, 'scripts.json'), JSON.stringify({ devnet: { stale: { codeHash: 'old' } } }));
    fs.writeFileSync(path.join(tmpDir, 'new.bc'), 'new');
    await expect(deploy({ network: Network.devnet, target: tmpDir, output })).rejects.toThrow('split_export');
    expect(JSON.parse(fs.readFileSync(path.join(output, 'scripts.json'), 'utf8')).devnet).toEqual({});
    expect(mockConfirm).not.toHaveBeenCalled();
    expect(mockDeployBinaries).not.toHaveBeenCalled();
  });

  it('preserves first-only consent for a quick deployment', async () => {
    setTty(true);
    const run = jest.spyOn(commands, 'runDeployments').mockRejectedValue(new Error('before RPC'));
    try {
      await expect(
        contractQuick('deploy', 'first.bc', { network: 'devnet', output: tmpDir }, new Set()),
      ).rejects.toThrow('before RPC');
      expect(run.mock.calls[0][2]).toMatchObject({ firstOnly: true, typeId: true });
    } finally {
      run.mockRestore();
    }
  });

  it('offers upgrades with an empty migration directory', async () => {
    setTty(true);
    const output = path.join(tmpDir, 'records');
    fs.mkdirSync(path.join(output, 'devnet', 'counter.bc', 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'counter.bc'), 'code');
    await deploy({ network: Network.devnet, target: tmpDir, output });
    expect(mockDeployBinaries.mock.calls[0][4].firstOnly).toBe(true);
  });

  it('redirects mainnet deployments to the reviewed workflow before signing', async () => {
    await expect(deploy({ network: Network.mainnet, target: './', privkey: BUILTIN_KEY, yes: true })).rejects.toThrow(
      /Mainnet requires offckb contract prepare/,
    );
  });

  it('filters directory artifacts with skip reasons and supports --only/--exclude, saving relative toml + dataHash', async () => {
    const projectDir = path.join(tmpDir, 'my project');
    const buildDir = path.join(projectDir, 'build', 'release');
    fs.mkdirSync(buildDir, { recursive: true });
    const elfBuf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(100, 0x99)]);
    fs.writeFileSync(path.join(buildDir, 'wots-c-lock'), elfBuf);
    fs.writeFileSync(path.join(buildDir, 'tiny.debug'), 'small debug');
    fs.writeFileSync(path.join(buildDir, 'script.bc'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(buildDir, 'notes.txt'), 'readme notes');

    const prevCwd = process.cwd();
    process.chdir(projectDir);
    const realProjectDir = fs.realpathSync(projectDir);
    try {
      const recipeTx = ccc.Transaction.from({
        outputs: [{ lock: { codeHash: '0x' + '11'.repeat(32), hashType: 'type', args: '0x' + '22'.repeat(20) } }],
        outputsData: ['0x010203'],
      });
      mockDeployBinaries.mockImplementation(async (out: string, bins: string[]) => {
        const records = bins.map((bin) => ({
          deploymentOptions: {
            name: path.basename(bin),
            binFilePath: bin,
            enableTypeId: false,
            lockScript: recipeTx.outputs[0].lock,
          },
          deploymentRecipe: {
            cellRecipes: [
              {
                name: path.basename(bin),
                txHash: '0x' + 'ab'.repeat(32),
                index: '0x0',
                occupiedCapacity: '0x8ac7230489e80000',
                dataHash: ccc.hashCkb('0x010203'),
              },
            ],
            depGroupRecipes: [],
          },
        }));
        await jest.requireActual('../src/deploy').saveArtifacts(out, records, Network.devnet);
        return { releases: [] };
      });

      await deploy({
        network: Network.devnet,
        target: path.join('build', 'release'),
        privkey: CUSTOM_KEY,
        yes: true,
        exclude: ['*.bc'],
      });

      // Default scan selected ELF + .bc, exclude removed .bc
      expect(mockDeployBinaries).toHaveBeenCalledWith(
        path.join(realProjectDir, 'deployment'),
        [path.join(realProjectDir, 'build', 'release', 'wots-c-lock')],
        CUSTOM_KEY,
        false,
        expect.anything(),
        undefined,
      );
      const skipLogs = (logger.info as jest.Mock).mock.calls.flat().join('\n');
      expect(skipLogs).toContain('tiny.debug');
      expect(skipLogs).toContain('debug symbol file (*.debug)');
      expect(skipLogs).toContain('notes.txt');

      // Check real saveArtifacts wrote relative path in deployment.toml and dataHash in scripts.json
      const tomlContent = fs.readFileSync(
        path.join(realProjectDir, 'deployment', 'devnet', 'wots-c-lock', 'deployment.toml'),
        'utf8',
      );
      expect(tomlContent).toContain('file = "build/release/wots-c-lock"');
      expect(tomlContent).not.toContain(realProjectDir);
      const scriptsJson = JSON.parse(fs.readFileSync(path.join(realProjectDir, 'deployment', 'scripts.json'), 'utf8'));
      expect(scriptsJson.devnet['wots-c-lock'].dataHash).toBe(ccc.hashCkb('0x010203'));

      // --only overrides default filter to pick notes.txt (partial deployment)
      mockDeployBinaries.mockClear();
      await deploy({
        network: Network.devnet,
        target: path.join('build', 'release'),
        privkey: CUSTOM_KEY,
        yes: true,
        only: ['notes.txt'],
      });
      expect(mockDeployBinaries).toHaveBeenCalledWith(
        expect.any(String),
        [path.join(realProjectDir, 'build', 'release', 'notes.txt')],
        CUSTOM_KEY,
        false,
        expect.anything(),
        undefined,
      );

      // Partial deployment must merge into scripts.json instead of wiping previously deployed contracts
      const mergedScriptsJson = JSON.parse(
        fs.readFileSync(path.join(realProjectDir, 'deployment', 'scripts.json'), 'utf8'),
      );
      expect(mergedScriptsJson.devnet['wots-c-lock'].dataHash).toBe(ccc.hashCkb('0x010203'));
      expect(mergedScriptsJson.devnet['notes.txt'].dataHash).toBe(ccc.hashCkb('0x010203'));
    } finally {
      process.chdir(prevCwd);
    }
  });

  it('deploy() preserves physical bytes for a relative --target containing symlink and ..', async () => {
    if (process.platform === 'win32') return;
    fs.mkdirSync(path.join(tmpDir, 'realA', 'sub'), { recursive: true });
    fs.symlinkSync(path.join(tmpDir, 'realA', 'sub'), path.join(tmpDir, 'link'), 'dir');
    fs.writeFileSync(path.join(tmpDir, 'contract.bc'), Buffer.from('wrong-bytes'));
    fs.writeFileSync(path.join(tmpDir, 'realA', 'contract.bc'), Buffer.from('right-bytes'));

    const prevCwd = process.cwd();
    process.chdir(tmpDir);
    try {
      await deploy({ network: Network.devnet, target: 'link/../contract.bc', privkey: CUSTOM_KEY, yes: true });
    } finally {
      process.chdir(prevCwd);
    }
    const passedPaths = mockDeployBinaries.mock.calls[0][1] as string[];
    expect(passedPaths).toHaveLength(1);
    expect(fs.readFileSync(passedPaths[0], 'utf8')).toBe('right-bytes');
  });

  it('resolveDeployTargetPath handles Windows drive-relative paths and keeps POSIX symlink traversal un-collapsed', () => {
    expect(resolveDeployTargetPath('C:build\\contract.bc', 'C:\\project', 'win32')).toBe(
      'C:\\project\\build\\contract.bc',
    );
    expect(resolveDeployTargetPath('C:\\abs\\contract.bc', 'C:\\project', 'win32')).toBe('C:\\abs\\contract.bc');
    expect(resolveDeployTargetPath('build\\contract.bc', 'C:\\project', 'win32')).toBe(
      'C:\\project\\build\\contract.bc',
    );
    expect(resolveDeployTargetPath('link/../contract.bc', '/home/dev/proj', 'posix')).toBe(
      '/home/dev/proj/link/../contract.bc',
    );
  });

  it('fails preflight readability before prompting or broadcasting any batch transactions', async () => {
    fs.writeFileSync(path.join(tmpDir, 'a.bc'), Buffer.from([1]));
    fs.writeFileSync(path.join(tmpDir, 'b.bc'), Buffer.from([2]));

    const realReadFileSync = fs.readFileSync.bind(fs);
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (file === path.join(tmpDir, 'b.bc')) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);

    try {
      await expect(deploy({ network: Network.devnet, target: tmpDir, privkey: CUSTOM_KEY })).rejects.toThrow(
        /Preflight readability/,
      );
      expect(mockDeployBinaries).not.toHaveBeenCalled();
      expect(mockConfirm).not.toHaveBeenCalled();
    } finally {
      readSpy.mockRestore();
    }
  });
});
