let mockFork: { source: 'mainnet' | 'testnet'; forkBlockNumber?: string } | null = null;

jest.mock('../src/cfg/setting', () => ({
  ...jest.requireActual('../src/cfg/setting'),
  readSettings: () => ({ devnet: { configPath: '/tmp/offckb-devnet' } }),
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
  findMainnetForkRpc,
  resolveMainnetForkOverride,
  validateMainnetForkSigning,
  warnIfMainnetForkSigning,
} from '../src/util/fork-safety';
import { MAINNET_GENESIS_HASH, TESTNET_GENESIS_HASH } from '../src/scripts/const';
import { logger } from '../src/util/logger';
import { Network } from '../src/type/base';

describe('Mainnet fork signing warning', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFork = null;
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

  it('requires an explicit override for an external key', () => {
    mockFork = { source: 'mainnet', forkBlockNumber: '100' };
    expect(() => validateMainnetForkSigning(Network.devnet, '0x' + '11'.repeat(32))).toThrow(
      '--allow-external-key-on-mainnet-fork',
    );
  });

  it('returns the fork boundary after an explicit external-key override', () => {
    mockFork = { source: 'mainnet', forkBlockNumber: '100' };
    expect(validateMainnetForkSigning(Network.devnet, '0x' + '11'.repeat(32), true)).toBe(100n);
  });

  it('fails closed when fork boundary metadata is missing', () => {
    mockFork = { source: 'mainnet' };
    expect(() => validateMainnetForkSigning(Network.devnet, accountConfig[0].privkey)).toThrow(
      'boundary metadata is missing',
    );
  });

  it('rejects a negative fork boundary', () => {
    mockFork = { source: 'mainnet', forkBlockNumber: '-1' };
    expect(() => validateMainnetForkSigning(Network.devnet, accountConfig[0].privkey)).toThrow(
      'Invalid Mainnet fork boundary metadata',
    );
  });
});

describe('findMainnetForkRpc', () => {
  const PROXY = 'http://127.0.0.1:28114';
  const NODE = 'http://user:secret@127.0.0.1:8114/?token=secret';
  const fork = { genesis_hash: MAINNET_GENESIS_HASH, permanent_difficulty_in_dummy: true };
  const answer = (responses: Record<string, unknown>) =>
    mockCallJsonRpc.mockImplementation(async (url: string) => {
      if (responses[url] === undefined) throw new Error(`connect ECONNREFUSED ${url}`);
      return responses[url];
    });

  beforeEach(() => jest.clearAllMocks());

  it('returns the first URL that answers as a Mainnet fork', async () => {
    answer({ [PROXY]: fork, [NODE]: fork });
    await expect(findMainnetForkRpc([PROXY, NODE])).resolves.toBe(PROXY);
    expect(mockCallJsonRpc.mock.calls).toEqual([[PROXY, 'get_consensus', [], expect.any(Number)]]);
  });

  it('uses the next URL when the first one does not answer', async () => {
    answer({ [NODE]: fork });
    await expect(findMainnetForkRpc([PROXY, NODE])).resolves.toBe(NODE);
  });

  it.each([
    ['a real Mainnet node', { ...fork, permanent_difficulty_in_dummy: false }],
    ['a node of another chain', { ...fork, genesis_hash: TESTNET_GENESIS_HASH }],
    ['a node that does not report the setting', { genesis_hash: MAINNET_GENESIS_HASH }],
    ['a node with an empty response', null],
  ])('refuses %s without trying the next URL', async (_name, consensus) => {
    answer({ [PROXY]: consensus, [NODE]: fork });
    await expect(findMainnetForkRpc([PROXY, NODE])).rejects.toThrow('is not a Mainnet fork');
    expect(mockCallJsonRpc).toHaveBeenCalledTimes(1);
  });

  it('refuses when no URL answers, without showing the URL or the cause', async () => {
    answer({});
    const error: Error = await findMainnetForkRpc([PROXY, NODE]).catch((e) => e);
    expect(error.message).toContain('could not check that the node at the devnet RPC URL is a Mainnet fork');
    expect(error.message).not.toMatch(/secret|127\.0\.0\.1|ECONNREFUSED/);
  });

  it('does not show the URL when the node is not a fork', async () => {
    answer({ [NODE]: { ...fork, permanent_difficulty_in_dummy: false } });
    const error: Error = await findMainnetForkRpc([NODE]).catch((e) => e);
    expect(error.message).not.toMatch(/secret|127\.0\.0\.1/);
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
