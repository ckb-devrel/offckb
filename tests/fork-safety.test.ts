let mockFork: { source: 'mainnet' | 'testnet'; forkBlockNumber?: string } | null = null;

jest.mock('../src/cfg/setting', () => ({
  ...jest.requireActual('../src/cfg/setting'),
  readSettings: () => ({ devnet: { configPath: '/tmp/offckb-devnet', rpcUrl: 'http://127.0.0.1:8114' } }),
}));
jest.mock('../src/devnet/fork', () => ({
  ...jest.requireActual('../src/devnet/fork'),
  readForkState: () => mockFork,
}));
const mockCallJsonRpc = jest.fn();
jest.mock('../src/util/json-rpc', () => ({ callJsonRpc: (...args: unknown[]) => mockCallJsonRpc(...args) }));
jest.mock('../src/util/logger', () => ({ logger: { warn: jest.fn() } }));

import accountConfig from '../account/account.json';
import {
  resolveMainnetForkOverride,
  validateMainnetForkSigning,
  warnIfMainnetForkSigning,
} from '../src/util/fork-safety';
import { logger } from '../src/util/logger';
import { Network } from '../src/type/base';

describe('Mainnet fork signing warning', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFork = null;
    mockCallJsonRpc.mockResolvedValue({ permanent_difficulty_in_dummy: true });
  });

  it('shows the replay warning for a built-in dev key', () => {
    mockFork = { source: 'mainnet' };
    warnIfMainnetForkSigning(Network.devnet, accountConfig[0].privkey);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith([
      'MAINNET FORK REPLAY RISK: CKB transactions have no chain id.',
      'A transaction spending cells copied from Mainnet can also be valid on Mainnet.',
      'Never use real private keys on a Mainnet fork, including in wallets and scripts. ' +
        'Use only built-in dev keys and fork-mined cells.',
    ]);
  });

  it('adds a high-signal warning for an external key', () => {
    mockFork = { source: 'mainnet' };
    warnIfMainnetForkSigning(Network.devnet, '0x' + '11'.repeat(32));
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(logger.warn).toHaveBeenLastCalledWith(expect.stringContaining('non-built-in private key'));
  });

  it('does not warn on pure devnet or public Testnet commands', () => {
    warnIfMainnetForkSigning(Network.devnet, accountConfig[0].privkey);
    mockFork = { source: 'mainnet' };
    warnIfMainnetForkSigning(Network.testnet, accountConfig[0].privkey);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('requires an explicit override for an external key', async () => {
    mockFork = { source: 'mainnet', forkBlockNumber: '100' };
    await expect(validateMainnetForkSigning(Network.devnet, '0x' + '11'.repeat(32))).rejects.toThrow(
      '--allow-external-key-on-mainnet-fork',
    );
  });

  it('returns the fork boundary after an explicit external-key override', async () => {
    mockFork = { source: 'mainnet', forkBlockNumber: '100' };
    await expect(validateMainnetForkSigning(Network.devnet, '0x' + '11'.repeat(32), true)).resolves.toBe(100n);
  });

  it('fails closed when fork boundary metadata is missing', async () => {
    mockFork = { source: 'mainnet' };
    await expect(validateMainnetForkSigning(Network.devnet, accountConfig[0].privkey)).rejects.toThrow(
      'boundary metadata is missing',
    );
  });

  it('rejects a negative fork boundary', async () => {
    mockFork = { source: 'mainnet', forkBlockNumber: '-1' };
    await expect(validateMainnetForkSigning(Network.devnet, accountConfig[0].privkey)).rejects.toThrow(
      'Invalid Mainnet fork boundary metadata',
    );
  });

  it.each([
    ['a real Mainnet node', { permanent_difficulty_in_dummy: false }],
    ['a node that does not report the setting', {}],
    ['an empty response', null],
  ])('refuses to sign when the RPC is %s', async (_name, consensus) => {
    mockFork = { source: 'mainnet', forkBlockNumber: '100' };
    mockCallJsonRpc.mockResolvedValue(consensus);
    await expect(validateMainnetForkSigning(Network.devnet, '0x' + '11'.repeat(32), true)).rejects.toThrow(
      'http://127.0.0.1:8114 is not the Mainnet fork',
    );
    expect(mockCallJsonRpc).toHaveBeenCalledWith('http://127.0.0.1:8114', 'get_consensus', [], expect.any(Number));
  });

  it('refuses to sign when the RPC cannot be checked', async () => {
    mockFork = { source: 'mainnet', forkBlockNumber: '100' };
    mockCallJsonRpc.mockRejectedValue(new Error('connect ECONNREFUSED'));
    await expect(validateMainnetForkSigning(Network.devnet, accountConfig[0].privkey)).rejects.toThrow(
      'connect ECONNREFUSED',
    );
  });

  it('does not check the RPC outside a Mainnet fork', async () => {
    mockCallJsonRpc.mockResolvedValue({ permanent_difficulty_in_dummy: false });
    await expect(validateMainnetForkSigning(Network.devnet, accountConfig[0].privkey)).resolves.toBeUndefined();
    mockFork = { source: 'testnet', forkBlockNumber: '100' };
    await expect(validateMainnetForkSigning(Network.devnet, accountConfig[0].privkey)).resolves.toBeUndefined();
    mockFork = { source: 'mainnet', forkBlockNumber: '100' };
    await expect(validateMainnetForkSigning(Network.testnet, accountConfig[0].privkey)).resolves.toBeUndefined();
    expect(mockCallJsonRpc).not.toHaveBeenCalled();
  });
});

describe('deprecated --allow-mainnet-replay-risk alias', () => {
  beforeEach(() => jest.clearAllMocks());

  it('folds the deprecated flag into the new option with a warning', () => {
    const options = resolveMainnetForkOverride({ allowMainnetReplayRisk: true });
    expect(options.allowExternalKeyOnMainnetFork).toBe(true);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('--allow-external-key-on-mainnet-fork'));
  });

  it('leaves options untouched when the deprecated flag is absent', () => {
    const options = resolveMainnetForkOverride({ allowExternalKeyOnMainnetFork: true });
    expect(options.allowExternalKeyOnMainnetFork).toBe(true);
    expect(logger.warn).not.toHaveBeenCalled();
  });
});
