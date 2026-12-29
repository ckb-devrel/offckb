import fs from 'fs';
import os from 'os';
import path from 'path';

let mockFork: { source: 'mainnet' | 'testnet' } | null = null;
let mockConfigPath = '/tmp/devnet';
const mockReadiness = jest.fn();

jest.mock('../src/cfg/setting', () => ({
  ...jest.requireActual('../src/cfg/setting'),
  readSettings: () => ({
    devnet: { configPath: mockConfigPath, rpcUrl: 'http://127.0.0.1:8114', rpcProxyPort: 28114 },
  }),
}));
jest.mock('../src/devnet/fork', () => ({
  ...jest.requireActual('../src/devnet/fork'),
  readForkState: () => mockFork,
}));
jest.mock('../src/devnet/readiness', () => ({ checkNodeReadiness: (...args: unknown[]) => mockReadiness(...args) }));
jest.mock('../src/util/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), result: jest.fn() },
}));

import { devnetInfo } from '../src/cmd/devnet-info';
import { logger } from '../src/util/logger';

describe('devnet info', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFork = null;
  });

  it('warns when indexed queries lag behind the node', async () => {
    mockReadiness.mockResolvedValue({
      ready: true,
      nodeTip: 100n,
      indexerTip: 90n,
      indexerLag: 10n,
      peers: 0,
    });

    await devnetInfo();

    expect(logger.warn).toHaveBeenCalledWith('Indexer lag: 10; indexed queries may be stale.');
    expect(logger.info).not.toHaveBeenCalledWith('Indexer lag: 10');
  });

  it('logs zero lag as informational', async () => {
    mockReadiness.mockResolvedValue({
      ready: true,
      nodeTip: 100n,
      indexerTip: 100n,
      indexerLag: 0n,
      peers: 0,
    });

    await devnetInfo();

    expect(logger.info).toHaveBeenCalledWith('Indexer lag: 0');
  });

  describe('on a fork', () => {
    const isolated = 'whitelist_only = true\nbootnodes = []\nmax_outbound_peers = 0\n';

    beforeEach(() => {
      mockFork = { source: 'mainnet' };
      mockConfigPath = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb-devnet-info-test-'));
    });
    afterEach(() => fs.rmSync(mockConfigPath, { recursive: true, force: true }));

    async function infoWith(networkToml: string | null, peers: number | undefined) {
      if (networkToml != null) {
        fs.writeFileSync(path.join(mockConfigPath, 'ckb.toml'), `[network]\n${networkToml}`);
      }
      mockReadiness.mockResolvedValue({ ready: true, nodeTip: 1n, indexerTip: 1n, indexerLag: 0n, peers });
      return devnetInfo();
    }

    it('reports an isolated config and the peer count separately', async () => {
      const result = await infoWith(isolated, 0);

      expect(result).toMatchObject({ networkConfig: 'isolated', peers: 0, networkIsolated: true });
      expect(logger.info).toHaveBeenCalledWith('Peers connected now: 0');
      expect(logger.info).toHaveBeenCalledWith('Fork network config: isolated (ckb.toml allows no peers)');
    });

    it('does not call the fork isolated when no peer is connected but the config allows peers', async () => {
      const result = await infoWith(
        'whitelist_only = false\nbootnodes = ["/ip4/1.2.3.4"]\nmax_outbound_peers = 8\n',
        0,
      );

      expect(result).toMatchObject({
        networkConfig: 'changed',
        networkConfigChanges: ['whitelist_only', 'bootnodes', 'max_outbound_peers'],
        networkIsolated: false,
      });
      expect(logger.warn).toHaveBeenCalledWith(
        expect.stringContaining('changed (whitelist_only, bootnodes, max_outbound_peers in ckb.toml)'),
      );
    });

    it('reports whitelisted peers, which CKB dials even in whitelist-only mode', async () => {
      const result = await infoWith(`${isolated}whitelist_peers = ["/ip4/1.2.3.4"]\n`, 0);

      expect(result).toMatchObject({ networkConfig: 'changed', networkConfigChanges: ['whitelist_peers'] });
    });

    it.each([
      ['whitelist_only', 'bootnodes = []\nmax_outbound_peers = 0\n'],
      ['bootnodes', 'whitelist_only = true\nmax_outbound_peers = 0\n'],
      ['max_outbound_peers', 'whitelist_only = true\nbootnodes = []\n'],
    ])('reports a missing %s setting as changed', async (setting, networkToml) => {
      const result = await infoWith(networkToml, 0);

      expect(result).toMatchObject({ networkConfig: 'changed', networkConfigChanges: [setting] });
    });

    it.each([
      ['whitelist_only', 'whitelist_only = "true"\nbootnodes = []\nmax_outbound_peers = 0\n'],
      ['whitelist_peers', `${isolated}whitelist_peers = ""\n`],
      ['bootnodes', 'whitelist_only = true\nbootnodes = ""\nmax_outbound_peers = 0\n'],
      ['max_outbound_peers', 'whitelist_only = true\nbootnodes = []\nmax_outbound_peers = "0"\n'],
    ])('reports a %s setting of the wrong type as changed', async (setting, networkToml) => {
      const result = await infoWith(networkToml, 0);

      expect(result).toMatchObject({ networkConfig: 'changed', networkConfigChanges: [setting] });
    });

    it('is not isolated while a peer is connected, whatever the config says', async () => {
      const result = await infoWith(isolated, 1);

      expect(result).toMatchObject({ networkConfig: 'isolated', networkIsolated: false });
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('has connected peers'));
    });

    it('keeps an unknown peer count unknown', async () => {
      const result = await infoWith(isolated, undefined);

      expect(result.networkConfig).toBe('isolated');
      expect(result.networkIsolated).toBeUndefined();
      expect(logger.info).toHaveBeenCalledWith('Peers connected now: unknown');
    });

    it('keeps an unreadable config unknown', async () => {
      const result = await infoWith(null, 0);

      expect(result.networkConfig).toBe('unknown');
      expect(result.networkIsolated).toBeUndefined();
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Fork network config: unknown'));
    });

    it.each(['network = []', 'network = 2026-01-01', 'network = "none"', '[[network]]\nwhitelist_only = true'])(
      'treats a network value that is not a table as unknown: %s',
      async (ckbToml) => {
        fs.writeFileSync(path.join(mockConfigPath, 'ckb.toml'), ckbToml);
        const result = await infoWith(null, 0);

        expect(result.networkConfig).toBe('unknown');
        expect(result.networkConfigChanges).toBeUndefined();
      },
    );

    it('says to never use real private keys on a Mainnet fork only', async () => {
      await infoWith(isolated, 0);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('Never use real private keys'));

      jest.clearAllMocks();
      mockFork = { source: 'testnet' };
      await infoWith(isolated, 0);
      expect(logger.warn).not.toHaveBeenCalled();
    });
  });
});
