const mockDeploy = jest.fn();
const mockDeposit = jest.fn();

jest.mock('../src/cmd/node', () => ({ startNode: jest.fn(), stopNode: jest.fn() }));
jest.mock('../src/cmd/accounts', () => ({ accounts: jest.fn() }));
jest.mock('../src/cmd/clean', () => ({ clean: jest.fn() }));
jest.mock('../src/cmd/deposit', () => ({ deposit: (...args: unknown[]) => mockDeposit(...args) }));
jest.mock('../src/cmd/deploy', () => ({ deploy: (...args: unknown[]) => mockDeploy(...args) }));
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
  beforeEach(() => {
    jest.clearAllMocks();
    process.exitCode = undefined;
  });

  afterEach(() => {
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

  it('leaves only/exclude undefined when flags are omitted', async () => {
    const runCli = loadCli();
    await runCli(['node', 'offckb', 'deploy', '--target', './build/release']);

    expect(mockDeploy).toHaveBeenCalledTimes(1);
    const opt = mockDeploy.mock.calls[0][0] as Record<string, unknown>;
    expect(opt.only).toBeUndefined();
    expect(opt.exclude).toBeUndefined();
  });
});
