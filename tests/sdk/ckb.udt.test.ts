import { ccc } from '@ckb-ccc/core';
import { CKB, UdtKind } from '../../src/sdk/ckb';
import { buildDevnetCCCClient } from '../../src/scripts/private';
import { Network } from '../../src/type/base';
import { logger } from '../../src/util/logger';

jest.mock('../../src/sdk/network', () => ({
  networks: {
    devnet: { rpc_url: 'http://localhost:8114', proxy_rpc_url: 'http://localhost:28114' },
    testnet: { rpc_url: 'http://testnet', proxy_rpc_url: 'http://testnet' },
    mainnet: { rpc_url: 'http://mainnet', proxy_rpc_url: 'http://mainnet' },
  },
}));

const mockFindMainnetForkRpc = jest.fn();
jest.mock('../../src/util/fork-safety', () => ({
  findMainnetForkRpc: (...args: unknown[]) => mockFindMainnetForkRpc(...args),
}));

jest.mock('../../src/scripts/private', () => ({
  buildDevnetCCCClient: jest.fn(() => mockClient),
  getDevnetSystemScriptsFromListHashes: jest.fn(() => ({
    sudt: {
      script: {
        codeHash: '0x' + 'c3'.repeat(32),
        hashType: 'type',
        cellDeps: [{ cellDep: { outPoint: { txHash: '0x' + 'aa'.repeat(32), index: 0 }, depType: 'depGroup' } }],
      },
    },
  })),
}));

const mockKnownScript = jest.fn();
const mockFindCellsByLock = jest.fn();
const mockFindCells = jest.fn();
const mockGetTransactionNoCache = jest.fn();
const mockClient = {
  getKnownScript: mockKnownScript,
  findCellsByLock: mockFindCellsByLock,
  findCells: mockFindCells,
  getTransactionNoCache: mockGetTransactionNoCache,
};

jest.mock('@ckb-ccc/core', () => {
  return {
    ccc: {
      ClientPublicTestnet: jest.fn(() => mockClient),
      ClientPublicMainnet: jest.fn(() => mockClient),
      Address: {
        fromString: jest.fn(async (address: string) => ({
          script: {
            codeHash: '0x' + '00'.repeat(32),
            hashType: 'type',
            args: address.startsWith('ckt1') ? '0x' + '11'.repeat(20) : '0x' + '22'.repeat(20),
          },
        })),
      },
      Script: {
        fromKnownScript: jest.fn(async (_client: unknown, script: unknown, args: string) => ({
          codeHash: script === 'XUdt' ? '0x' + 'dd'.repeat(32) : '0x' + 'cc'.repeat(32),
          hashType: 'type',
          args,
        })),
        from: jest.fn((script: unknown) => script),
      },
      KnownScript: { XUdt: 'XUdt', TypeId: 'TypeId' },
      udtBalanceFrom: jest.fn((data: string) => {
        if (!data || data === '0x') return 0n;
        if (data === '0xbad') throw new Error('corrupted');
        return BigInt(data);
      }),
      fixedPointFrom: jest.fn((value: string | number) => BigInt(value) * BigInt(10 ** 8)),
      numToBytes: jest.fn((value: bigint, bytes: number) => value.toString(16).padStart(bytes * 2, '0')),
      hexFrom: jest.fn((value: string) => '0x' + value),
      Transaction: {
        from: jest.fn(() => ({
          outputs: [],
          outputsData: [],
          inputs: [],
          cellDeps: [],
          addCellDeps: jest.fn(),
          addInput: jest.fn(),
          addOutput: jest.fn(),
          completeInputsByUdt: jest.fn(),
          completeInputsByCapacity: jest.fn(),
          completeFeeBy: jest.fn(),
          getInputsUdtBalance: jest.fn().mockResolvedValue(0n),
          getOutputsUdtBalance: jest.fn().mockReturnValue(0n),
        })),
      },
      CellOutput: {
        from: jest.fn((output: unknown) => output),
      },
      SignerCkbPrivateKey: jest.fn(() => ({
        getAddressObjSecp256k1: jest.fn().mockResolvedValue({
          script: { hash: () => '0x' + '00'.repeat(32) },
        }),
        sendTransaction: jest.fn().mockResolvedValue('0xtxhash'),
      })),
    },
  };
});

function createCKB(network: Network = Network.devnet) {
  return new CKB({ network, isEnableProxyRpc: false });
}

describe('CKB SDK UDT helpers', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockKnownScript.mockResolvedValue({
      codeHash: '0x' + 'dd'.repeat(32),
      hashType: 'type',
      cellDeps: [{ cellDep: { outPoint: { txHash: '0x' + 'aa'.repeat(32), index: 0 }, depType: 'depGroup' } }],
    });
  });

  describe('buildUdtTypeScript', () => {
    it('should build xUDT type script from known script', async () => {
      const ckb = createCKB();
      const type = await ckb.buildUdtTypeScript('xudt', '0x' + '12'.repeat(32));
      expect(type.codeHash).toBe('0x' + 'dd'.repeat(32));
      expect(type.args).toBe('0x' + '12'.repeat(32));
    });

    it('should build SUDT type script from system scripts', async () => {
      const ckb = createCKB();
      const type = await ckb.buildUdtTypeScript('sudt', '0x' + '12'.repeat(32));
      expect(type.codeHash).toBe('0x' + 'c3'.repeat(32));
      expect(type.args).toBe('0x' + '12'.repeat(32));
    });
  });

  describe('detectUdtBalances', () => {
    beforeEach(() => {
      mockFindCells.mockImplementation(async function* (searchKey: { script: { codeHash: string } }) {
        const isSudt = searchKey.script.codeHash === '0x' + 'c3'.repeat(32);
        if (isSudt) {
          yield makeCell('sudt', '0xabcd', '100');
          yield makeCell('sudt', '0xabcd', '200');
        } else {
          yield makeCell('xudt', '0xbeef', '50');
        }
      });
    });

    it('should aggregate UDT balances by kind and args', async () => {
      const ckb = createCKB();

      const balances = await ckb.detectUdtBalances('ckt1q9gry5zgmceslalm9x6s5xgnqe9cjn6y0q3c9');

      expect(balances).toHaveLength(2);
      expect(balances.find((b) => b.kind === 'sudt' && b.args === '0xabcd')?.balance).toBe('300');
      expect(balances.find((b) => b.kind === 'xudt' && b.args === '0xbeef')?.balance).toBe('50');
    });

    it('should skip corrupted UDT cells instead of failing', async () => {
      mockFindCells.mockImplementation(async function* (searchKey: { script: { codeHash: string } }) {
        const isSudt = searchKey.script.codeHash === '0x' + 'c3'.repeat(32);
        if (!isSudt) {
          return;
        }
        yield makeCell('sudt', '0xabcd', '100');
        yield makeCell('sudt', '0xabcd', '0xbad');
        yield makeCell('sudt', '0xabcd', '200');
      });

      const ckb = createCKB();
      const balances = await ckb.detectUdtBalances('ckt1q9gry5zgmceslalm9x6s5xgnqe9cjn6y0q3c9');

      expect(balances).toHaveLength(1);
      expect(balances[0].balance).toBe('300');
    });
  });

  describe('udtIssue type args handling', () => {
    it('should warn when SUDT issue receives a user type args', async () => {
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const ckb = createCKB();

      await ckb.udtIssue({
        privateKey: '0x' + '11'.repeat(32),
        kind: 'sudt',
        amount: '100',
        typeArgs: '0x' + '12'.repeat(32),
      });

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('--type-args is ignored'));
      warnSpy.mockRestore();
    });
  });

  describe('Mainnet fork input boundary', () => {
    const input = { previousOutput: { txHash: '0x' + 'ab'.repeat(32), index: 0 } };

    it('rejects an input copied from at or before the fork boundary', async () => {
      mockGetTransactionNoCache.mockResolvedValue({ blockNumber: 100n });
      const ckb = createCKB();

      await expect(
        (
          ckb as unknown as {
            assertInputsCreatedAfter: (
              client: unknown,
              tx: { inputs: (typeof input)[] },
              block: bigint,
            ) => Promise<void>;
          }
        ).assertInputsCreatedAfter(mockClient, { inputs: [input] }, 100n),
      ).rejects.toThrow('at or before the Mainnet fork boundary');
    });

    describe('with cells created on the fork', () => {
      const hash = (byte: string) => '0x' + byte.repeat(32);
      const spends = (...txHashes: string[]) => ({
        inputs: txHashes.map((txHash, index) => ({ previousOutput: { txHash, index } })),
      });
      const cellbase = { blockNumber: 101n, transaction: spends(hash('00')) };
      const copied = { blockNumber: 100n, transaction: spends(hash('99')) };
      const assertInputs = (...txHashes: string[]) =>
        (
          createCKB() as unknown as {
            assertInputsCreatedAfter: (client: unknown, tx: ReturnType<typeof spends>, block: bigint) => Promise<void>;
          }
        ).assertInputsCreatedAfter(mockClient, spends(...txHashes), 100n);
      const check = (chain: Record<string, unknown>, ...txHashes: string[]) => {
        mockGetTransactionNoCache.mockImplementation(async (txHash: string) => chain[txHash]);
        return assertInputs(...txHashes);
      };

      it('allows a cell mined on the fork', async () => {
        await expect(check({ [hash('a1')]: cellbase }, hash('a1'))).resolves.toBeUndefined();
      });

      it('allows a cell that depends on a fork-mined cell, even next to a copied one', async () => {
        const chain = {
          [hash('a1')]: cellbase,
          [hash('a2')]: copied,
          [hash('b1')]: { blockNumber: 102n, transaction: spends(hash('a2'), hash('a1')) },
          [hash('b2')]: { blockNumber: 103n, transaction: spends(hash('b1')) },
        };
        await expect(check(chain, hash('b2'))).resolves.toBeUndefined();
      });

      it('rejects a cell that comes only from copied cells', async () => {
        const chain = {
          [hash('a2')]: copied,
          [hash('b1')]: { blockNumber: 102n, transaction: spends(hash('a2')) },
          [hash('b2')]: { blockNumber: 103n, transaction: spends(hash('b1')) },
        };
        await expect(check(chain, hash('b1'))).rejects.toThrow('only from cells copied from Mainnet');
        await expect(check(chain, hash('b2'))).rejects.toThrow('only from cells copied from Mainnet');
      });

      it('rejects such a cell when another input is fork-mined', async () => {
        const chain = {
          [hash('a1')]: cellbase,
          [hash('a2')]: copied,
          [hash('b1')]: { blockNumber: 102n, transaction: spends(hash('a2')) },
        };
        await expect(check(chain, hash('a1'), hash('b1'))).rejects.toThrow('only from cells copied from Mainnet');
      });

      it('fails closed when an earlier transaction cannot be verified', async () => {
        const chain = { [hash('b1')]: { blockNumber: 102n, transaction: spends(hash('a2')) } };
        await expect(check(chain, hash('b1'))).rejects.toThrow('could not verify the origin block of transaction');
      });

      it('fails closed when looking up an earlier transaction fails', async () => {
        mockGetTransactionNoCache.mockImplementation(async (txHash: string) => {
          if (txHash === hash('b1')) return { blockNumber: 102n, transaction: spends(hash('a2')) };
          throw new Error('rpc unavailable');
        });
        await expect(assertInputs(hash('b1'))).rejects.toThrow('rpc unavailable');
      });

      it('looks up shared ancestors once per input', async () => {
        // Each level spends two outputs of the previous one, so walking every path would take 2^20 lookups.
        const depth = 20;
        const level = (n: number) => '0x' + n.toString(16).padStart(64, '0');
        const chain: Record<string, unknown> = { [level(1)]: copied };
        for (let n = 2; n <= depth; n++) {
          chain[level(n)] = { blockNumber: 101n, transaction: spends(level(n - 1), level(n - 1)) };
        }
        mockGetTransactionNoCache.mockClear();
        await expect(check(chain, level(depth))).rejects.toThrow('only from cells copied from Mainnet');
        expect(mockGetTransactionNoCache).toHaveBeenCalledTimes(depth);
      });
    });

    it('fails closed when an input origin cannot be verified', async () => {
      mockGetTransactionNoCache.mockResolvedValue(undefined);
      const ckb = createCKB();

      await expect(
        (
          ckb as unknown as {
            assertInputsCreatedAfter: (
              client: unknown,
              tx: { inputs: (typeof input)[] },
              block: bigint,
            ) => Promise<void>;
          }
        ).assertInputsCreatedAfter(mockClient, { inputs: [input] }, 100n),
      ).rejects.toThrow('could not verify the origin block');
    });
  });

  describe('sending on a Mainnet fork', () => {
    const PROXY = 'http://localhost:28114';
    const NODE = 'http://localhost:8114';
    const key = '0x' + '11'.repeat(32);
    const buildClient = buildDevnetCCCClient as jest.Mock;
    const Signer = ccc.SignerCkbPrivateKey as unknown as jest.Mock;
    const usualClient = { ...mockClient, cache: { usual: true } };
    const pinnedClient = { ...mockClient, getTransactionNoCache: jest.fn() };
    const txFrom = ccc.Transaction.from as jest.Mock;
    const emptyTx = txFrom.getMockImplementation()!;
    // One fork-mined input, looked up only through the pinned client.
    const fundedTx = () => ({
      ...emptyTx(),
      inputs: [{ previousOutput: { txHash: '0x' + 'a1'.repeat(32), index: 0 } }],
    });
    const senders = () => Signer.mock.results.map((r, i) => [Signer.mock.calls[i][0], r.value.sendTransaction]);
    const send = (ckb: CKB) => ckb.deployScript(new Uint8Array([1]), key, 100n);

    beforeEach(() => {
      buildClient.mockReset().mockReturnValueOnce(usualClient).mockReturnValue(pinnedClient);
      txFrom.mockImplementation(fundedTx);
      pinnedClient.getTransactionNoCache.mockResolvedValue({
        blockNumber: 101n,
        transaction: { inputs: [{ previousOutput: { txHash: '0x' + '00'.repeat(32), index: 0 } }] },
      });
    });
    afterEach(() => {
      buildClient.mockReset().mockImplementation(() => mockClient);
      txFrom.mockImplementation(emptyTx);
    });

    it('checks inputs, signs and sends through the checked URL only', async () => {
      mockFindMainnetForkRpc.mockResolvedValue(NODE);
      await send(new CKB({ network: Network.devnet }));

      expect(mockFindMainnetForkRpc.mock.calls).toEqual([[[PROXY, NODE]]]);
      expect(buildClient).toHaveBeenLastCalledWith(NODE, [], usualClient.cache);
      expect(pinnedClient.getTransactionNoCache).toHaveBeenCalled();
      expect(mockGetTransactionNoCache).not.toHaveBeenCalled();
      for (const [client, sendTransaction] of senders()) {
        expect(sendTransaction).toHaveBeenCalledTimes(client === pinnedClient ? 1 : 0);
      }
    });

    it('checks the URL again for every transaction', async () => {
      mockFindMainnetForkRpc.mockResolvedValueOnce(PROXY).mockRejectedValueOnce(new Error('not a Mainnet fork'));
      const ckb = new CKB({ network: Network.devnet });
      await send(ckb);
      await expect(send(ckb)).rejects.toThrow('not a Mainnet fork');

      const sent = senders().reduce((sum, [, sendTransaction]) => sum + sendTransaction.mock.calls.length, 0);
      expect(sent).toBe(1);
    });

    it('checks only the node URL when the proxy is disabled', async () => {
      mockFindMainnetForkRpc.mockResolvedValue(NODE);
      await send(createCKB());
      expect(mockFindMainnetForkRpc).toHaveBeenCalledWith([NODE]);
    });

    it('does not check the URL without a fork boundary', async () => {
      await new CKB({ network: Network.devnet }).deployScript(new Uint8Array([1]), key);
      expect(mockFindMainnetForkRpc).not.toHaveBeenCalled();
      expect(buildClient).toHaveBeenCalledTimes(1);
    });
  });

  describe('udtDestroy', () => {
    const typeArgs = '0x' + '12'.repeat(32);
    const privateKey = '0x' + '11'.repeat(32);
    const signerCtor = ccc.SignerCkbPrivateKey as unknown as jest.Mock;

    beforeEach(() => {
      mockFindCellsByLock.mockReset();
    });

    const seedCells = (kind: UdtKind) => {
      mockFindCellsByLock.mockImplementation(async function* () {
        yield makeCell(kind, typeArgs, '100', 0);
        yield makeCell(kind, typeArgs, '200', 1);
      });
    };

    it.each(['sudt', 'xudt'] as const)('destroys the full balance (%s) and keeps a zero-balance cell', async (kind) => {
      seedCells(kind);
      const ckb = createCKB();

      const txHash = await ckb.udtDestroy({ privateKey, kind, typeArgs, amount: '300' });

      expect(txHash).toBe('0xtxhash');

      const signer = signerCtor.mock.results[0].value as {
        getAddressObjSecp256k1: () => Promise<{ script: { hash: () => string } }>;
        sendTransaction: jest.Mock;
      };
      const from = await signer.getAddressObjSecp256k1();
      const sendTx = signer.sendTransaction;
      expect(sendTx).toHaveBeenCalledTimes(1);
      const tx = sendTx.mock.calls[0][0] as {
        addInput: jest.Mock;
        addOutput: jest.Mock;
        addCellDeps: jest.Mock;
        completeInputsByCapacity: jest.Mock;
        completeFeeBy: jest.Mock;
      };

      expect(tx.addInput).toHaveBeenCalledTimes(2);
      expect(tx.addInput).toHaveBeenCalledWith({ previousOutput: { txHash: '0x' + '00'.repeat(32), index: 0 } });
      expect(tx.addInput).toHaveBeenCalledWith({ previousOutput: { txHash: '0x' + '00'.repeat(32), index: 1 } });

      expect(tx.addOutput).toHaveBeenCalledTimes(1);
      const [output, data] = tx.addOutput.mock.calls[0] as [Record<string, unknown>, string];
      expect(output.lock).toBe(from.script);
      expect(output.type).toEqual({
        codeHash: kind === 'sudt' ? '0x' + 'c3'.repeat(32) : '0x' + 'dd'.repeat(32),
        hashType: 'type',
        args: typeArgs,
      });
      expect(output.capacity).toBe(0n);
      expect(data).toBe('0x' + '00'.repeat(16));

      expect(tx.addCellDeps).toHaveBeenCalledWith([
        { outPoint: { txHash: '0x' + 'aa'.repeat(32), index: 0 }, depType: 'depGroup' },
      ]);
      expect(tx.completeInputsByCapacity).toHaveBeenCalledTimes(1);
      expect(tx.completeFeeBy).toHaveBeenCalledTimes(1);
    });

    it.each(['sudt', 'xudt'] as const)('destroys part of the balance (%s) and returns the remainder', async (kind) => {
      seedCells(kind);
      const ckb = createCKB();

      const txHash = await ckb.udtDestroy({ privateKey, kind, typeArgs, amount: '100' });

      expect(txHash).toBe('0xtxhash');
      const signer = signerCtor.mock.results[0].value as { sendTransaction: jest.Mock };
      const tx = signer.sendTransaction.mock.calls[0][0] as { addOutput: jest.Mock };
      expect(tx.addOutput).toHaveBeenCalledTimes(1);
      // The numToBytes mock is not a real little-endian encoder, so assert the call args rather than the encoded hex.
      expect(ccc.numToBytes as unknown as jest.Mock).toHaveBeenCalledWith(200n, 16);
    });

    it('rejects an amount above the total balance without sending', async () => {
      seedCells('sudt');
      const ckb = createCKB();

      await expect(ckb.udtDestroy({ privateKey, kind: 'sudt', typeArgs, amount: '301' })).rejects.toThrow(
        'Insufficient UDT balance: 300 < 301',
      );

      const signer = signerCtor.mock.results[0].value as { sendTransaction: jest.Mock };
      expect(signer.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects a zero amount without sending', async () => {
      const ckb = createCKB();

      await expect(ckb.udtDestroy({ privateKey, kind: 'sudt', typeArgs, amount: '0' })).rejects.toThrow(
        'invalid UDT amount "0"',
      );

      const signer = signerCtor.mock.results[0].value as { sendTransaction: jest.Mock };
      expect(signer.sendTransaction).not.toHaveBeenCalled();
    });

    it('rejects when input cells exceed maxInputCells without sending', async () => {
      seedCells('sudt');
      const ckb = createCKB();

      await expect(
        ckb.udtDestroy({ privateKey, kind: 'sudt', typeArgs, amount: '300' }, { maxInputCells: 1 }),
      ).rejects.toThrow('Too many UDT cells to destroy');

      const signer = signerCtor.mock.results[0].value as { sendTransaction: jest.Mock };
      expect(signer.sendTransaction).not.toHaveBeenCalled();
    });
  });
});

function makeCell(kind: UdtKind, args: string, balance: string, index = 0) {
  const codeHash = kind === 'sudt' ? '0x' + 'c3'.repeat(32) : '0x' + 'dd'.repeat(32);
  return {
    outPoint: { txHash: '0x' + '00'.repeat(32), index },
    cellOutput: {
      type: { codeHash, hashType: 'type', args },
    },
    outputData: balance,
  };
}
