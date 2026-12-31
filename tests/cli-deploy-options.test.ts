const mockDeploy = jest.fn();
const mockDeposit = jest.fn();
const mockContractPrepare = jest.fn();

jest.mock('../src/cmd/node', () => ({ startNode: jest.fn(), stopNode: jest.fn() }));
jest.mock('../src/cmd/accounts', () => ({ accounts: jest.fn() }));
jest.mock('../src/cmd/clean', () => ({ clean: jest.fn() }));
jest.mock('../src/cmd/deposit', () => ({ deposit: (...args: unknown[]) => mockDeposit(...args) }));
jest.mock('../src/cmd/deploy', () => ({ deploy: (...args: unknown[]) => mockDeploy(...args) }));
jest.mock('../src/cmd/contract', () => ({ contractPrepare: (...args: unknown[]) => mockContractPrepare(...args) }));
jest.mock('../src/cmd/transfer', () => ({ transfer: jest.fn() }));
jest.mock('../src/cmd/balance', () => ({ balanceOf: jest.fn() }));
jest.mock('../src/cmd/udt', () => ({ udtIssue: jest.fn(), udtDestroy: jest.fn() }));
jest.mock('../src/cmd/create', () => ({ createScriptProject: jest.fn() }));
jest.mock('../src/cmd/config', () => ({ Config: jest.fn() }));
jest.mock('../src/cmd/devnet-config', () => ({ devnetConfig: jest.fn() }));
jest.mock('../src/cmd/devnet-fork', () => ({ devnetFork: jest.fn() }));
jest.mock('../src/cmd/devnet-info', () => ({ devnetInfo: jest.fn() }));
jest.mock('../src/cmd/debug', () => ({
  debugSingleScript: jest.fn(),
  debugTransaction: jest.fn(),
  parseSingleScriptOption: jest.fn(),
}));
jest.mock('../src/cmd/system-scripts', () => ({ printSystemScripts: jest.fn() }));
jest.mock('../src/cmd/transfer-all', () => ({ transferAll: jest.fn() }));
jest.mock('../src/cmd/status', () => ({ status: jest.fn() }));
jest.mock('../src/scripts/gen', () => ({ genSystemScriptsJsonFile: jest.fn() }));
jest.mock('../src/tools/ckb-debugger', () => ({ CKBDebugger: { runWithArgs: jest.fn() } }));
jest.mock('../src/util/logger', () => ({
  logger: {
    success: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
    result: jest.fn(),
    failure: jest.fn(),
    setJsonMode: jest.fn(),
    isJsonMode: jest.fn(() => false),
    hasResult: jest.fn(() => false),
  },
}));

function loadCli() {
  jest.resetModules();
  const cli = require('../src/cli') as typeof import('../src/cli');
  return cli.runCli;
}

describe('deploy CLI --only / --exclude options', () => {
  const originalDirectory = process.env.OFFCKB_DEPLOYMENT_DIR;
  beforeEach(() => {
    delete process.env.OFFCKB_DEPLOYMENT_DIR;
    jest.clearAllMocks();
    process.exitCode = undefined;
  });

  afterEach(() => {
    if (originalDirectory === undefined) delete process.env.OFFCKB_DEPLOYMENT_DIR;
    else process.env.OFFCKB_DEPLOYMENT_DIR = originalDirectory;
    process.exitCode = undefined;
  });

  it('parses repeatable --only/--exclude flags and passes them to deploy without touching deposit', async () => {
    const runCli = loadCli();
    await runCli([
      'node',
      'offckb',
      'deploy',
      '--network',
      'testnet',
      '--target',
      'build/release',
      '--only',
      'wots-*',
      '--only',
      '*.bc',
      '--exclude',
      '*.debug,*.pdb',
      '--yes',
    ]);

    expect(process.exitCode).toBeUndefined();
    expect(mockDeploy).toHaveBeenCalledTimes(1);
    expect(mockDeploy).toHaveBeenCalledWith(
      expect.objectContaining({
        network: 'testnet',
        target: 'build/release',
        only: ['wots-*', '*.bc'],
        exclude: ['*.debug,*.pdb'],
        yes: true,
      }),
    );
    expect(mockDeposit).not.toHaveBeenCalled();
  });

  it('resolves the deployment directory per invocation and respects explicit overrides', async () => {
    const runCli = loadCli();
    const previous = process.env.OFFCKB_DEPLOYMENT_DIR;
    try {
      process.env.OFFCKB_DEPLOYMENT_DIR = 'custom';
      await runCli(['node', 'offckb', 'deploy', '--fail-on-empty']);
      expect(mockDeploy.mock.calls[0][0]).toMatchObject({ output: 'custom', failOnEmpty: true });
      await runCli(['node', 'offckb', 'contract', 'prepare', 'deploy', 'demo.bc', '-o', 'override']);
      expect(mockContractPrepare.mock.calls[0][2].output).toBe('override');
      await runCli(['node', 'offckb', 'contract', 'prepare', 'deploy', 'demo.bc']);
      expect(mockContractPrepare.mock.calls[1][2].output).toBe('custom');
    } finally {
      if (previous === undefined) delete process.env.OFFCKB_DEPLOYMENT_DIR;
      else process.env.OFFCKB_DEPLOYMENT_DIR = previous;
    }
  });

  it('validates the effective deployment directory without trimming valid paths', async () => {
    const runCli = loadCli();
    process.env.OFFCKB_DEPLOYMENT_DIR = '  ';
    await runCli(['node', 'offckb', 'deploy']);
    expect(process.exitCode).toBe(1);
    expect(mockDeploy).not.toHaveBeenCalled();
    await runCli(['node', 'offckb', 'contract', 'prepare', 'deploy', 'demo.bc']);
    expect(mockContractPrepare).not.toHaveBeenCalled();
    await runCli(['node', 'offckb', 'deploy', '--output', ' out ']);
    expect(mockDeploy.mock.calls[0][0].output).toBe(' out ');
  });

  it('leaves only/exclude undefined when flags are omitted', async () => {
    const runCli = loadCli();
    await runCli(['node', 'offckb', 'deploy', '--target', './build/release']);

    expect(mockDeploy).toHaveBeenCalledTimes(1);
    const opt = mockDeploy.mock.calls[0][0] as Record<string, unknown>;
    expect(opt.only).toBeUndefined();
    expect(opt.exclude).toBeUndefined();
  });

  it('does not carry Testnet, a signing key or confirmation into the next deployment', async () => {
    const runCli = loadCli();
    await runCli([
      'node',
      'offckb',
      'deploy',
      '--network',
      'testnet',
      '--privkey-file',
      'test.key',
      '--yes',
      '--only',
      'one.bc',
    ]);
    await runCli(['node', 'offckb', 'deploy', '--target', 'dist']);
    const options = mockDeploy.mock.calls[1][0];
    expect(options.network).toBe('devnet');
    expect(options.privkeyFile).toBeUndefined();
    expect(options.yes).toBeUndefined();
    expect(options.only).toBeUndefined();
  });

  it('keeps prepare options local to one invocation and never calls the signing path', async () => {
    const runCli = loadCli();
    const prefix = ['node', 'offckb', 'contract', 'prepare'];
    await runCli([...prefix, 'upgrade', 'my counter.bc', '--migration', 'old.json', '--plan', 'new.json', '-o', 'out']);
    await runCli([...prefix, 'deploy', 'new.bc', '--type-id']);
    expect(mockContractPrepare).toHaveBeenCalledTimes(2);
    expect(mockContractPrepare.mock.calls[0].slice(0, 3)).toEqual([
      'upgrade',
      'my counter.bc',
      expect.objectContaining({ network: 'devnet', output: 'out', migration: 'old.json', plan: 'new.json' }),
    ]);
    const [action, artifact, options, reserved] = mockContractPrepare.mock.calls[1];
    expect([action, artifact]).toEqual(['deploy', 'new.bc']);
    expect(options).toEqual({ network: 'devnet', output: './deployment', typeId: true });
    expect(reserved.has('contract')).toBe(true);
    expect(mockDeploy).not.toHaveBeenCalled();
  });
});
