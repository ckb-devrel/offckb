import http from 'http';
import { AddressInfo } from 'net';
import accountConfig from '../account/account.json';

let mockRpcUrls: Record<'devnet' | 'testnet' | 'mainnet', string>;
let mockFork: { source: 'mainnet' | 'testnet' } | null = null;
let mockReadiness: { ready: boolean; indexerTip?: bigint; indexerLag?: bigint } | undefined;

jest.mock('../src/cfg/setting', () => {
  const actual = jest.requireActual('../src/cfg/setting');
  return {
    ...actual,
    readSettings: () => {
      const { devnet, testnet, mainnet, ...rest } = actual.defaultSettings;
      return {
        ...rest,
        devnet: { ...devnet, rpcUrl: mockRpcUrls.devnet },
        testnet: { ...testnet, rpcUrl: mockRpcUrls.testnet },
        mainnet: { ...mainnet, rpcUrl: mockRpcUrls.mainnet },
      };
    },
  };
});
jest.mock('../src/devnet/fork', () => ({
  ...jest.requireActual('../src/devnet/fork'),
  readForkState: () => mockFork,
}));
jest.mock('../src/devnet/readiness', () => ({
  ...jest.requireActual('../src/devnet/readiness'),
  warnIfForkIndexerIsBehind: async () => mockReadiness,
}));

interface RpcRequest {
  network: string;
  method: string;
  params: [{ script: { args: string } }];
}
type RpcReply = { id?: number; result: unknown } | { id?: number; error: unknown };

const accountIndex = (request: RpcRequest) =>
  accountConfig.findIndex((account) => account.lockScript.args === request.params[0].script.args);
const capacity = (ckb: number) => ({ result: { capacity: `0x${(BigInt(ckb) * BigInt(10 ** 8)).toString(16)}` } });
const rpcError = { error: { code: -32000, message: 'rate limited' } };

// Each run loads a fresh CLI, which is slow on a cold transform cache.
jest.setTimeout(60000);

describe('accounts --network and --with-balance', () => {
  let servers: http.Server[];
  let requests: RpcRequest[];
  let reply: (request: RpcRequest) => RpcReply;
  let concurrent: number;
  let maxConcurrent: number;
  let stdout: string;
  let stderr: string;

  const startRpc = async (network: string) => {
    const server = http.createServer((req, res) => {
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      const chunks: Buffer[] = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const { id, method, params } = JSON.parse(Buffer.concat(chunks).toString());
        const request = { network, method, params };
        requests.push(request);
        // Hold the reply so that overlapping requests are really in flight together.
        setTimeout(() => {
          concurrent -= 1;
          res.end(JSON.stringify({ jsonrpc: '2.0', id, ...reply(request) }));
        }, 10);
      });
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };

  // Commander keeps parsed option values on its shared program, so load a fresh CLI per run.
  const run = async (...args: string[]) => {
    jest.resetModules();
    stdout = '';
    stderr = '';
    const { logger } = await import('../src/util/logger');
    const lines = (text: string | string[]) => `${[text].flat().join('\n')}\n`;
    jest.spyOn(logger, 'info').mockImplementation((text) => {
      if (!logger.isJsonMode()) stdout += lines(text);
    });
    jest.spyOn(logger, 'warn').mockImplementation((text) => void (stderr += lines(text)));
    jest.spyOn(logger, 'error').mockImplementation((text) => void (stderr += lines(text)));
    const { runCli } = await import('../src/cli');
    await runCli(['node', 'offckb', 'accounts', ...args]);
  };
  const runJson = async (...args: string[]) => {
    await run(...args, '--json');
    return JSON.parse(stdout);
  };

  beforeEach(async () => {
    servers = [];
    requests = [];
    concurrent = 0;
    maxConcurrent = 0;
    reply = (request) => capacity(accountIndex(request) * 100);
    mockFork = null;
    mockReadiness = undefined;
    mockRpcUrls = {
      devnet: await startRpc('devnet'),
      testnet: await startRpc('testnet'),
      mainnet: await startRpc('mainnet'),
    };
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

  afterEach(async () => {
    jest.restoreAllMocks();
    process.exitCode = undefined;
    await Promise.all(
      servers.map((server) => {
        server.closeAllConnections();
        return new Promise((resolve) => server.close(resolve));
      }),
    );
  });

  it.each([
    ['devnet', 'DEVNET', /^ckt1/],
    ['testnet', 'TESTNET', /^ckt1/],
    ['mainnet', 'MAINNET', /^ckb1/],
  ])('reads all balances on %s in a single command', async (network, context, address) => {
    const result = await runJson('--network', network, '--with-balance');

    expect(result).toMatchObject({ ok: true, command: 'accounts', context, forked: false });
    expect(result.accounts).toHaveLength(accountConfig.length);
    result.accounts.forEach((account: Record<string, unknown>, index: number) => {
      expect(account.address).toMatch(address);
      expect(account.spendableCkb).toBe(String(index * 100));
    });
    expect(requests).toHaveLength(accountConfig.length);
    expect(new Set(requests.map((request) => `${request.network}:${request.method}`))).toEqual(
      new Set([`${network}:get_cells_capacity`]),
    );
    expect(maxConcurrent).toBeGreaterThan(1);
    expect(maxConcurrent).toBeLessThanOrEqual(10);
  });

  it('counts only plain CKB cells of the exact lock', async () => {
    await run('--network', 'testnet', '--with-balance');

    const { codeHash, hashType, args } = accountConfig[0].lockScript;
    expect(requests.find((request) => accountIndex(request) === 0)?.params[0]).toMatchObject({
      script: { code_hash: codeHash, hash_type: hashType, args },
      script_type: 'lock',
      script_search_mode: 'exact',
      filter: { script_len_range: ['0x0', '0x1'], output_data_len_range: ['0x0', '0x1'] },
    });
  });

  it('prints the balances and does not claim devnet funding on a public network', async () => {
    await run('--network', 'testnet', '--with-balance');

    expect(stdout).toContain('Print account list for TESTNET');
    expect(stdout).not.toContain('42_000_000_00000000');
    expect(stdout.match(/^spendable_ckb: \d+$/gm)).toHaveLength(accountConfig.length);
    expect(stderr).toContain('Never send real funds to them');
  });

  it('does not touch the network without --with-balance', async () => {
    const result = await runJson('--network', 'testnet');

    expect(result.context).toBe('TESTNET');
    expect(result.accounts[0]).not.toHaveProperty('spendableCkb');
    expect(requests).toEqual([]);
  });

  it('keeps the devnet result unchanged without the new options', async () => {
    const result = await runJson();

    expect(requests).toEqual([]);
    expect(result).toEqual({
      ok: true,
      command: 'accounts',
      context: 'DEVNET',
      forked: false,
      accounts: accountConfig.map(({ address, privkey, pubkey, lockScript }, index) => ({
        index,
        address,
        privkey,
        pubkey,
        lockArg: lockScript.args,
        lockScript,
      })),
    });
  });

  it('hides private keys on Mainnet unless asked', async () => {
    await run('--network', 'mainnet');
    expect(stdout + stderr).not.toContain(accountConfig[0].privkey);
    expect(stdout).toContain('hidden by default on Mainnet.');
    expect(stderr).toContain('Never send real funds to them');

    const hidden = await runJson('--network', 'mainnet');
    expect(hidden.accounts[0]).not.toHaveProperty('privkey');
    expect(stderr).toContain('Never send real funds to them');

    const shown = await runJson('--network', 'mainnet', '--show-private-keys');
    expect(shown.accounts[0].privkey).toBe(accountConfig[0].privkey);
  });

  it.each([
    ['an RPC error', rpcError, 'RPC error -32000'],
    ['an empty indexer reply', { result: null }, 'no valid capacity'],
    ['a missing capacity', { result: {} }, 'no valid capacity'],
    ['an empty capacity', { result: { capacity: '' } }, 'no valid capacity'],
    ['a capacity without digits', { result: { capacity: '0x' } }, 'no valid capacity'],
    ['a capacity that is not hex', { result: { capacity: 100 } }, 'no valid capacity'],
    ['a reply to another request', { id: 999, ...capacity(5) }, 'invalid RPC response'],
    ['an RPC error for another request', { id: 999, ...rpcError }, 'invalid RPC response'],
  ])('reports %s for one account as unavailable, not as 0', async (_name, failure, reason) => {
    reply = (request) => (accountIndex(request) === 7 ? failure : capacity(1));

    const result = await runJson('--network', 'testnet', '--with-balance');
    expect(result.accounts[7]).not.toHaveProperty('spendableCkb');
    expect(result.accounts[7].balanceError).toContain(reason);
    expect(result.accounts[8]).toMatchObject({ spendableCkb: '1' });
    expect(result.accounts[8]).not.toHaveProperty('balanceError');

    await run('--network', 'testnet', '--with-balance');
    expect(stdout.match(/^spendable_ckb: unavailable \(.+\)$/gm)).toHaveLength(1);
    expect(stdout.match(/^spendable_ckb: 1$/gm)).toHaveLength(accountConfig.length - 1);
    expect(stderr).toContain('Failed to query the balance of 1 of 20 accounts on TESTNET');
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ['RPC errors', rpcError, 'RPC error -32000'],
    ['malformed capacities', { result: { capacity: '' } }, 'no valid capacity'],
    ['mismatched ids', { id: 999, ...capacity(5) }, 'invalid RPC response'],
  ])('fails without a result when all queries return %s', async (_name, failure, reason) => {
    reply = () => failure;
    await run('--network', 'testnet', '--with-balance', '--json');

    expect(process.exitCode).toBe(1);
    expect(stdout).toBe('');
    expect(JSON.parse(stderr.trim().split('\n').at(-1)!)).toEqual({
      ok: false,
      code: 'COMMAND_FAILED',
      message: expect.stringContaining(`Failed to query account balances on TESTNET: ${reason}`),
    });
  });

  it('names the cause but never the endpoint or the raw reply', async () => {
    const secret = 'secret-api-key';
    const url = new URL(mockRpcUrls.testnet);
    url.pathname = `/${secret}`;
    url.search = `?token=${secret}`;
    mockRpcUrls.testnet = url.href;
    const failure = { error: { code: -32000, message: `denied for ${url.href}` } };

    reply = (request) => (accountIndex(request) === 7 ? failure : capacity(1));
    const result = await runJson('--network', 'testnet', '--with-balance');
    expect(result.accounts[7].balanceError).toBe('RPC error -32000');
    expect(stdout + stderr).not.toContain(secret);

    reply = () => failure;
    await run('--network', 'testnet', '--with-balance');
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('Failed to query account balances on TESTNET: RPC error -32000');
    expect(stdout + stderr).not.toContain(secret);

    // Nothing listens on this port any more. The connection error itself names the host and port.
    const closed = new URL(await startRpc('closed'));
    await new Promise((resolve) => servers.pop()!.close(resolve));
    url.port = closed.port;
    mockRpcUrls.testnet = url.href;
    await run('--network', 'testnet', '--with-balance');
    expect(stderr).toContain('Failed to query account balances on TESTNET: connection refused');
    expect(stdout + stderr).not.toContain(secret);
    expect(stdout + stderr).not.toContain(url.port);
    expect(stdout).not.toContain('spendable_ckb');

    // fetch refuses a URL with credentials, and its error repeats the URL.
    url.password = secret;
    mockRpcUrls.testnet = url.href;
    await run('--network', 'testnet', '--with-balance');
    expect(stderr).toContain('Failed to query account balances on TESTNET: request failed');
    expect(stdout + stderr).not.toContain(secret);
  });

  it.each([
    ['a cause with a code', { code: 'secret', message: 'secret', cause: { code: 'secret' } }],
    ['a cause with a known code', { name: 'secret', cause: { code: 'ECONNREFUSED', message: 'secret' } }],
    ['the name of a local error', { name: 'TimeoutError', message: 'secret' }],
    ['a string', 'secret'],
  ])('does not repeat or trust the fields of an RPC error with %s', async (_name, error) => {
    reply = (request) => (accountIndex(request) === 7 ? { error } : capacity(1));
    const result = await runJson('--network', 'testnet', '--with-balance');
    expect(result.accounts[7].balanceError).toBe('RPC error');
    expect(stdout + stderr).not.toContain('secret');

    reply = () => ({ error });
    await run('--network', 'testnet', '--with-balance');
    expect(process.exitCode).toBe(1);
    expect(stderr).toMatch(/Failed to query account balances on TESTNET: RPC error$/m);
    expect(stdout + stderr).not.toContain('secret');
  });

  it('reports the HTTP status without waiting for the body of a failed response', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(503);
      res.write('never finished');
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    mockRpcUrls.testnet = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    await run('--network', 'testnet', '--with-balance');
    expect(process.exitCode).toBe(1);
    expect(stderr).toContain('Failed to query account balances on TESTNET: HTTP status 503');
  });

  it('rejects an unknown network', async () => {
    await run('--network', 'tesnet');

    expect(process.exitCode).toBe(1);
    expect(stderr).toContain("'tesnet' is invalid");
  });

  it('ignores a forked devnet when a public network is selected', async () => {
    mockFork = { source: 'mainnet' };
    const result = await runJson('--network', 'testnet', '--with-balance');

    expect(result).toMatchObject({ context: 'TESTNET', forked: false });
    expect(result.accounts[0].address).toMatch(/^ckt1/);
    expect(new Set(requests.map((request) => request.network))).toEqual(new Set(['testnet']));
  });

  describe('on a forked devnet', () => {
    beforeEach(() => {
      mockFork = { source: 'mainnet' };
      mockReadiness = { ready: true, indexerTip: BigInt(10), indexerLag: BigInt(0) };
    });

    it.each([[[]], [['--with-balance']]])('reads balances from the caught-up fork with %j', async (args) => {
      const result = await runJson(...args);

      expect(result).toMatchObject({ context: 'DEVNET (fork of MAINNET)', forked: true });
      expect(result.accounts[3]).toMatchObject({ address: expect.stringMatching(/^ckb1/), spendableCkb: '300' });
      expect(new Set(requests.map((request) => request.network))).toEqual(new Set(['devnet']));
    });

    it('still fails on any failed query without --with-balance', async () => {
      reply = (request) => (accountIndex(request) === 7 ? rpcError : capacity(1));
      await run();
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain('RPC error -32000');
    });

    it('refuses --with-balance while the indexer is behind', async () => {
      mockReadiness = { ready: true, indexerTip: BigInt(10), indexerLag: BigInt(5) };
      await run('--with-balance');
      expect(process.exitCode).toBe(1);
      expect(stderr).toContain('its indexer has not caught up');

      process.exitCode = undefined;
      const result = await runJson();
      expect(result.accounts[0]).not.toHaveProperty('spendableCkb');
      expect(requests).toEqual([]);
    });
  });
});
