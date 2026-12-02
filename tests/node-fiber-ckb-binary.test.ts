import { EventEmitter } from 'events';

const mockSpawn = jest.fn();
const mockExecFileSync = jest.fn();
const mockProxyStart = jest.fn();
const mockProxyStop = jest.fn();
const mockAcquireEnvLock = jest.fn();
const mockStartFiberEnvironment = jest.fn();
const mockPrintFiberSummary = jest.fn();
const mockInstallCKBBinary = jest.fn().mockResolvedValue(undefined);
const mockGetVersionFromBinary = jest.fn().mockReturnValue('0.207.0');

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: (...args: unknown[]) => mockSpawn(...args),
  execFileSync: (...args: unknown[]) => mockExecFileSync(...args),
}));
jest.mock('../src/node/install', () => ({
  installCKBBinary: (...args: unknown[]) => mockInstallCKBBinary(...args),
  getVersionFromBinary: (...args: unknown[]) => mockGetVersionFromBinary(...args),
}));
jest.mock('../src/node/init-chain', () => ({
  ...jest.requireActual('../src/node/init-chain'),
  initChainIfNeeded: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/cfg/setting', () => ({
  readSettings: () => ({
    bins: { defaultCKBVersion: '0.207.0' },
    devnet: {
      configPath: '/tmp/offckb-devnet',
      dataPath: '/tmp/offckb-devnet/data',
      rpcUrl: 'http://127.0.0.1:8114',
      rpcProxyPort: 28114,
    },
  }),
  getCKBBinaryPath: (version: string) => `/tmp/ckb-${version}`,
}));
jest.mock('../src/devnet/fork', () => ({
  readForkState: () => null,
  markForkFirstRunComplete: jest.fn(),
}));
jest.mock('../src/devnet/stale-miner', () => ({
  ...jest.requireActual('../src/devnet/stale-miner'),
  reapStaleMiners: jest.fn().mockResolvedValue([]),
}));
jest.mock('../src/devnet/readiness', () => ({
  checkNodeReadiness: jest.fn().mockResolvedValue({ ready: false, rpcUrl: 'http://127.0.0.1:8114' }),
  waitForNodeReady: jest.fn().mockResolvedValue({ ready: true, rpcUrl: 'http://127.0.0.1:8114' }),
}));
jest.mock('../src/tools/rpc-proxy', () => ({
  createRPCProxy: () => ({ start: mockProxyStart, stop: mockProxyStop }),
}));
jest.mock('../src/fiber/env-lock', () => ({
  acquireEnvLock: (...args: unknown[]) => mockAcquireEnvLock(...args),
}));
jest.mock('../src/fiber/manager', () => ({
  startFiberEnvironment: (...args: unknown[]) => mockStartFiberEnvironment(...args),
  stopFiberNodes: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/cmd/fiber', () => ({
  printFiberSummary: (...args: unknown[]) => mockPrintFiberSummary(...args),
}));
jest.mock('../src/util/child-lifetime', () => ({
  bindChildrenToProcessLifetime: () => ({
    track: jest.fn(),
    stopAll: jest.fn(),
    dispose: jest.fn(),
  }),
}));
jest.mock('../src/util/session-signals', () => ({
  installSessionSignalHandlers: () => ({
    delegate: () => jest.fn(),
    setShutdown: jest.fn(),
    dispose: jest.fn(),
  }),
}));
jest.mock('../src/util/logger', () => ({
  logger: {
    success: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    debug: jest.fn(),
    error: jest.fn(),
    result: jest.fn(),
  },
}));

import { nodeDevnet } from '../src/cmd/node';

const SAMPLE_LIST_HASHES = `[offckb]
spec_hash = "0x0000000000000000000000000000000000000000000000000000000000000001"
genesis = "0x0000000000000000000000000000000000000000000000000000000000000002"
cellbase = "0x0000000000000000000000000000000000000000000000000000000000000003"
dep_groups = []

[[offckb.system_cells]]
path = "specs/cells/secp256k1_blake160_sighash_all"
tx_hash = "0x00000000000000000000000000000000000000000000000000000000000000aa"
index = 1
data_hash = "0x0000000000000000000000000000000000000000000000000000000000000011"
type_hash = "0x0000000000000000000000000000000000000000000000000000000000000012"

[[offckb.system_cells]]
path = "specs/cells/auth"
tx_hash = "0x00000000000000000000000000000000000000000000000000000000000000aa"
index = 20
data_hash = "0x0000000000000000000000000000000000000000000000000000000000000020"

[[offckb.system_cells]]
path = "specs/cells/funding_lock"
tx_hash = "0x00000000000000000000000000000000000000000000000000000000000000aa"
index = 21
data_hash = "0x0000000000000000000000000000000000000000000000000000000000000021"

[[offckb.system_cells]]
path = "specs/cells/commitment_lock"
tx_hash = "0x00000000000000000000000000000000000000000000000000000000000000aa"
index = 22
data_hash = "0x0000000000000000000000000000000000000000000000000000000000000022"

[[offckb.system_cells]]
path = "specs/cells/sudt"
tx_hash = "0x00000000000000000000000000000000000000000000000000000000000000aa"
index = 5
data_hash = "0x0000000000000000000000000000000000000000000000000000000000000005"
type_hash = "0x0000000000000000000000000000000000000000000000000000000000000055"

[[offckb.system_cells]]
path = "specs/cells/xudt"
tx_hash = "0x00000000000000000000000000000000000000000000000000000000000000aa"
index = 6
data_hash = "0x0000000000000000000000000000000000000000000000000000000000000006"
type_hash = "0x0000000000000000000000000000000000000000000000000000000000000066"
`;

class FakeChild extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  kill = jest.fn((_signal?: NodeJS.Signals) => {
    this.killed = true;
    return true;
  });
}

describe('nodeDevnet --fiber chain hash binary selection', () => {
  let ckb: FakeChild;
  let miner: FakeChild;

  beforeEach(() => {
    jest.clearAllMocks();
    ckb = new FakeChild();
    miner = new FakeChild();
    mockSpawn.mockReturnValueOnce(ckb).mockImplementationOnce(() => {
      process.nextTick(() => miner.emit('spawn'));
      return miner;
    });
    mockAcquireEnvLock.mockReturnValue({ release: jest.fn() });
    mockStartFiberEnvironment.mockResolvedValue({ nodes: [] });
    mockExecFileSync.mockReturnValue(SAMPLE_LIST_HASHES);
  });

  it('uses explicit --binary-path for list-hashes instead of default CKB binary', async () => {
    await nodeDevnet({ fiber: true, binaryPath: '/custom/path/to/ckb' });

    expect(mockExecFileSync).toHaveBeenCalledWith(
      '/custom/path/to/ckb',
      ['list-hashes', '-C', '/tmp/offckb-devnet'],
      { encoding: 'utf-8' },
    );
    expect(mockStartFiberEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({
        chainScripts: expect.objectContaining({
          genesisHash: '0x0000000000000000000000000000000000000000000000000000000000000002',
        }),
      }),
    );
  });

  it('uses non-default CKB --version binary for list-hashes instead of default CKB binary', async () => {
    await nodeDevnet({ fiber: true, version: '0.205.0' });

    expect(mockInstallCKBBinary).toHaveBeenCalledWith('0.205.0');
    expect(mockExecFileSync).toHaveBeenCalledWith(
      '/tmp/ckb-0.205.0',
      ['list-hashes', '-C', '/tmp/offckb-devnet'],
      { encoding: 'utf-8' },
    );
    expect(mockStartFiberEnvironment).toHaveBeenCalledWith(
      expect.objectContaining({
        chainScripts: expect.objectContaining({
          genesisHash: '0x0000000000000000000000000000000000000000000000000000000000000002',
        }),
      }),
    );
  });
});
