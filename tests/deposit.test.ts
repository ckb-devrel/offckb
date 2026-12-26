import { Network } from '../src/type/base';
import { CWBTC_TYPE_ARGS, DEFAULT_FAUCET_BASE_URL } from '../src/cmd/deposit';

const mockTransferAll = jest.fn();
const mockBuildAddress = jest.fn();
const mockWaitForTxConfirm = jest.fn();
const mockTransfer = jest.fn().mockResolvedValue('0xdevnethash');
const mockValidateMainnetForkSigning = jest.fn();
const mockFetch = jest.fn();

jest.mock('../src/sdk/ckb', () => ({
  CKB: jest.fn().mockImplementation(() => ({
    buildSecp256k1Address: mockBuildAddress,
    waitForTxConfirm: mockWaitForTxConfirm,
    transferAll: mockTransferAll,
    transfer: mockTransfer,
  })),
}));
jest.mock('../src/util/request', () => ({
  Request: { fetch: (...args: unknown[]) => mockFetch(...args) },
}));
jest.mock('../src/util/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), result: jest.fn() },
}));
jest.mock('../src/devnet/readiness', () => ({ warnIfForkIndexerIsBehind: jest.fn() }));
jest.mock('../src/util/fork-safety', () => ({
  validateMainnetForkSigning: (...args: unknown[]) => mockValidateMainnetForkSigning(...args),
}));

import { deposit } from '../src/cmd/deposit';
import { logger } from '../src/util/logger';

const ADDR = 'ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqvwg2cen8extgq8s5puft8vf40px3f599cytcyd8';
const MAINNET_ADDR =
  'ckb1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqdpmvhw70ef70hklpkg62s8wtrst3zf7jshsjzqx';
const TX_HASH = '0x' + 'ab'.repeat(32);
const OTHER_ADDR = 'ckt1qzda0cr08m85hc8jlnfp3zer7xulejywt49kt2rr0vthywaa50xwsqg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3zygfhutwy';
const CONFIG_OK = {
  mode: 'pudge-real',
  network: 'ckb_testnet',
  explorer: 'https://testnet.explorer.nervos.org',
  assets: ['ckb', 'cwbtc'],
};

function fakeResponse(status: number, body: unknown) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { status, statusText: `status ${status}`, text: async () => text };
}

function confirmedClaim(overrides: Record<string, unknown> = {}) {
  return {
    id: 123,
    asset: 'ckb',
    address: ADDR,
    status: 'confirmed',
    batch_status: 'confirmed',
    tx_hash: TX_HASH,
    rejection_reason: null,
    ...overrides,
  };
}

interface MockRouteOptions {
  config?: unknown;
  configStatus?: number;
  postResponses?: Array<ReturnType<typeof fakeResponse> | Error>;
  polls?: Array<ReturnType<typeof fakeResponse>>;
}

function setupMockFetch(opts: MockRouteOptions = {}) {
  const postQueue = [...(opts.postResponses ?? [fakeResponse(200, { id: 123, status: 'queued', deduped: false })])];
  const pollQueue = [...(opts.polls ?? [])];
  let lastClaimId = 123;
  let lastAsset = 'ckb';

  mockFetch.mockImplementation(async (url: string, init?: { method?: string; body?: string }) => {
    if (url.endsWith('/api/config')) {
      return fakeResponse(opts.configStatus ?? 200, opts.config ?? CONFIG_OK);
    }
    if (init?.method === 'POST') {
      const next = postQueue.length > 1 ? postQueue.shift()! : postQueue[0];
      if (next instanceof Error) throw next;
      const payload = JSON.parse(String(init.body ?? '{}')) as { asset?: string };
      if (payload.asset) lastAsset = payload.asset;
      return next;
    }
    if (pollQueue.length > 0) {
      const next = pollQueue.length > 1 ? pollQueue.shift()! : pollQueue[0];
      return next;
    }
    return fakeResponse(200, confirmedClaim({ id: lastClaimId, asset: lastAsset }));
  });
}

function callsTo(fragment: string, method?: string) {
  return mockFetch.mock.calls.filter(([url, init]) => {
    if (!(url as string).includes(fragment)) return false;
    if (!method) return true;
    return ((init as { method?: string })?.method ?? 'GET') === method;
  });
}

describe('deposit command', () => {
  const originalEnv = process.env.OFFCKB_FAUCET_URL;

  beforeEach(() => {
    jest.clearAllMocks();
    delete process.env.OFFCKB_FAUCET_URL;
    mockTransfer.mockResolvedValue('0xdevnethash');
    setupMockFetch();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (originalEnv === undefined) delete process.env.OFFCKB_FAUCET_URL;
    else process.env.OFFCKB_FAUCET_URL = originalEnv;
  });

  describe('local validation (no HTTP)', () => {
    it.each(['5000', '10001', '0', 'abc', '1.5', '10000000000'])(
      'rejects invalid CKB tier %s locally without HTTP',
      async (bad) => {
        await expect(deposit(ADDR, bad, { network: Network.testnet })).rejects.toThrow(
          /fixed CKB claim tiers: 10000, 100000, 300000/,
        );
        expect(mockFetch).not.toHaveBeenCalled();
      },
    );

    it('rejects non-100 cWBTC amounts and devnet cWBTC claims locally', async () => {
      for (const bad of ['50', '99', '101', '1.5', '0']) {
        await expect(deposit(ADDR, bad, { network: Network.testnet, asset: 'cwbtc' })).rejects.toThrow(
          /fixed 100 cWBTC/,
        );
      }
      await expect(deposit(ADDR, undefined, { network: Network.devnet, asset: 'cwbtc' })).rejects.toThrow(
        /offckb udt issue/,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects mainnet, malformed, and missing addresses locally without HTTP', async () => {
      for (const bad of [MAINNET_ADDR, 'ckt1badchecksum', 'not-an-address', '']) {
        await expect(deposit(bad, undefined, { network: Network.testnet })).rejects.toThrow(/address/i);
      }
      await expect(deposit(undefined as unknown as string, undefined, { network: Network.testnet })).rejects.toThrow(
        /address/i,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects invalid faucet base URLs locally (query, hash, protocol, empty flag)', async () => {
      for (const badUrl of [
        'https://faucet.example.com/?asset=cwbtc',
        'https://faucet.example.com/#top',
        'ftp://faucet.example.com',
        'not-a-url',
      ]) {
        await expect(deposit(ADDR, undefined, { network: Network.testnet, faucetUrl: badUrl })).rejects.toThrow(
          /faucet/i,
        );
      }
      await expect(deposit(ADDR, undefined, { network: Network.testnet, faucetUrl: '   ' })).rejects.toThrow(
        /faucet-url/i,
      );
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects invalid timeout values locally without HTTP', async () => {
      for (const badTimeout of [0, -5, 'abc', Infinity, NaN]) {
        await expect(deposit(ADDR, undefined, { network: Network.testnet, timeout: badTimeout })).rejects.toThrow(
          /--timeout/,
        );
      }
      expect(mockFetch).not.toHaveBeenCalled();
    });

    it('rejects mainnet network via validateNetworkOpt unchanged', async () => {
      await expect(deposit(ADDR, undefined, { network: Network.mainnet })).rejects.toThrow(/Mainnet/i);
      expect(mockFetch).not.toHaveBeenCalled();
    });
  });

  describe('CKB and cWBTC claims', () => {
    it('defaults CKB to 10000 and posts directly to toAddress with required headers and result payload', async () => {
      await expect(deposit(ADDR, undefined, { network: Network.testnet })).resolves.toBe(TX_HASH);

      const postCalls = callsTo('/api/claims', 'POST');
      expect(postCalls).toHaveLength(1);
      const [postUrl, postInit] = postCalls[0] as [string, { headers: Record<string, string>; body: string }];
      expect(postUrl).toBe(`${DEFAULT_FAUCET_BASE_URL}/api/claims`);
      expect(postInit.headers['Content-Type']).toBe('application/json');
      expect(postInit.headers.Accept).toBe('application/json');
      expect(postInit.headers['X-Faucet-Client']).toBe('offckb');
      expect(postInit.headers['User-Agent']).toMatch(/^offckb\/.+/);

      const body = JSON.parse(postInit.body) as Record<string, unknown>;
      expect(body).toEqual({
        asset: 'ckb',
        address: ADDR,
        amount: 10000,
        request_id: expect.any(String),
      });
      expect((body.request_id as string).length).toBeGreaterThan(0);

      // All faucet HTTP calls (config, POST, poll) carry attribution headers.
      for (const [, init] of mockFetch.mock.calls) {
        const headers = (init as { headers: Record<string, string> }).headers;
        expect(headers['X-Faucet-Client']).toBe('offckb');
        expect(headers['User-Agent']).toMatch(/^offckb\/.+/);
      }

      expect(logger.result).toHaveBeenCalledTimes(1);
      expect(logger.result).toHaveBeenCalledWith(
        expect.objectContaining({
          command: 'deposit',
          network: Network.testnet,
          source: 'pudge-faucet',
          asset: 'ckb',
          toAddress: ADDR,
          amount: '10000',
          amountBase: '10000',
          claimId: 123,
          requestId: body.request_id,
          txHash: TX_HASH,
          status: 'confirmed',
        }),
      );
    });

    it.each(['100000', '300000'])('sends explicit CKB tier %s as an integer', async (tier) => {
      await expect(deposit(ADDR, tier, { network: Network.testnet })).resolves.toBe(TX_HASH);
      const [, init] = callsTo('/api/claims', 'POST')[0] as [string, { body: string }];
      expect(JSON.parse(init.body).amount).toBe(Number(tier));
    });

    it('claims fixed 100 cWBTC (default and explicit) and includes xUDT metadata in result and tips', async () => {
      for (const amount of [undefined, '100']) {
        jest.clearAllMocks();
        setupMockFetch();
        await expect(
          deposit(ADDR, amount, { network: Network.testnet, asset: 'cwbtc', pollIntervalMs: 5 }),
        ).resolves.toBe(TX_HASH);

        const [, init] = callsTo('/api/claims', 'POST')[0] as [string, { body: string }];
        expect(JSON.parse(init.body)).toMatchObject({ asset: 'cwbtc', address: ADDR, amount: 100 });
        expect(logger.result).toHaveBeenCalledTimes(1);
        expect(logger.result).toHaveBeenCalledWith(
          expect.objectContaining({
            asset: 'cwbtc',
            amount: '100',
            amountBase: '10000000000',
            udtKind: 'xudt',
            udtTypeArgs: CWBTC_TYPE_ARGS,
            decimals: 8,
          }),
        );
      }
    });

    it('performs no relay, no transferAll, no random key generation, and logs no private keys', async () => {
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).resolves.toBe(TX_HASH);
      expect(mockTransferAll).not.toHaveBeenCalled();
      expect(mockBuildAddress).not.toHaveBeenCalled();
      expect(mockTransfer).not.toHaveBeenCalled();
      for (const call of (logger.info as jest.Mock).mock.calls) {
        expect(call.join(' ')).not.toMatch(/private key/i);
      }
    });
  });

  describe('polling lifecycle', () => {
    it('waits through queued -> batched (with tx_hash) -> broadcast until confirmed', async () => {
      setupMockFetch({
        polls: [
          fakeResponse(200, { status: 'queued', batch_status: null, tx_hash: null }),
          fakeResponse(200, { status: 'batched', batch_status: 'batched', tx_hash: TX_HASH }),
          fakeResponse(200, { status: 'broadcast', batch_status: 'broadcast', tx_hash: TX_HASH }),
          fakeResponse(200, confirmedClaim()),
        ],
      });

      let settled = false;
      const p = deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 30 }).then((hash) => {
        settled = true;
        return hash;
      });

      await new Promise((r) => setTimeout(r, 20));
      expect(settled).toBe(false); // batched/broadcast must not resolve as deposit success
      await expect(p).resolves.toBe(TX_HASH);
      expect(settled).toBe(true);
      expect(callsTo('/api/claims/123').length).toBeGreaterThanOrEqual(4);
      expect(logger.result).toHaveBeenCalledTimes(1);
    });

    it('rejects on failed status and on batch_status rejected with rejection_reason', async () => {
      setupMockFetch({
        polls: [fakeResponse(200, { status: 'failed', batch_status: 'confirmed', rejection_reason: null })],
      });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(
        /status=failed/,
      );
      expect(logger.result).not.toHaveBeenCalled();

      setupMockFetch({
        polls: [
          fakeResponse(200, {
            status: 'failed',
            batch_status: 'rejected',
            rejection_reason: 'tx rejected by script',
          }),
        ],
      });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(
        /rejection_reason: tx rejected by script.*batch_status=rejected|batch_status=rejected.*rejection_reason: tx rejected by script/,
      );
    });

    it('tolerates transient poll errors and treats 3 consecutive 404s as fatal', async () => {
      setupMockFetch({
        polls: [
          fakeResponse(404, { error: 'not_found', detail: 'no claim with id 123' }),
          fakeResponse(502, '<html>bad gateway</html>'),
          fakeResponse(200, confirmedClaim()),
        ],
      });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).resolves.toBe(TX_HASH);

      setupMockFetch({ polls: [fakeResponse(404, '<html>404</html>')] });
      mockFetch.mockClear();
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(/404/);
      expect(callsTo('/api/claims/123').length).toBe(3);
    });
  });

  describe('timeouts and overall deadline', () => {
    it('times out on stuck queued claim with claimId/requestId/status and never re-POSTs', async () => {
      jest.useFakeTimers();
      setupMockFetch({ polls: [fakeResponse(200, { status: 'queued', batch_status: null, tx_hash: null })] });

      let caught: Error | undefined;
      const p = deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        caught = e;
      });

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(10_500);
      await p;

      expect(caught).toBeDefined();
      expect(caught!.message).toContain('claimId=123');
      expect(caught!.message).toContain('requestId=');
      expect(caught!.message).toContain('status=queued');
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
    });

    it('enforces overall deadline when a pending GET request ignores abort signals', async () => {
      jest.useFakeTimers();
      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (init?.method === 'POST') return fakeResponse(200, { id: 7, status: 'queued', deduped: false });
        return new Promise(() => {}); // never settles
      });

      let caught: Error | undefined;
      const p = deposit(ADDR, undefined, { network: Network.testnet, timeout: 5, pollIntervalMs: 100 }).catch(
        (e: Error) => {
          caught = e;
        },
      );

      await jest.advanceTimersByTimeAsync(0);
      expect(caught).toBeUndefined();
      await jest.advanceTimersByTimeAsync(5100);
      await p;

      expect(caught).toBeDefined();
      expect(caught!.message).toContain('claimId=7');
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
    });

    it('enforces overall deadline when a pending POST ignores abort signals', async () => {
      jest.useFakeTimers();
      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        return new Promise(() => {}); // POST hangs forever
      });

      let caught: Error | undefined;
      const p = deposit(ADDR, undefined, { network: Network.testnet, timeout: 3 }).catch((e: Error) => {
        caught = e;
      });

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(3500);
      await p;

      expect(caught).toBeDefined();
      expect(caught!.message).toMatch(/timed out submitting faucet claim/);
      expect(caught!.message).toContain('request_id=');
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
    });
  });

  describe('idempotent POST retries and non-retryable errors', () => {
    it('retries network failures with identical request_id and body, then polls that claim id', async () => {
      jest.useFakeTimers();
      setupMockFetch({
        postResponses: [new Error('socket hang up'), fakeResponse(200, { id: 7, status: 'queued', deduped: true })],
        polls: [fakeResponse(200, confirmedClaim({ id: 7 }))],
      });

      const p = deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 50 });
      const assertion = expect(p).resolves.toBe(TX_HASH);

      await jest.advanceTimersByTimeAsync(0);
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
      await jest.advanceTimersByTimeAsync(1100); // first backoff = 1s
      await assertion;

      const postCalls = callsTo('/api/claims', 'POST');
      expect(postCalls).toHaveLength(2);
      expect((postCalls[0][1] as { body: string }).body).toBe((postCalls[1][1] as { body: string }).body);
      expect(callsTo('/api/claims/7')).toHaveLength(1);
    });

    it('retries 503 with non-JSON body and 502 HTML, but gives up after 3 attempts cleanly', async () => {
      jest.useFakeTimers();
      setupMockFetch({
        postResponses: [
          fakeResponse(503, '<html>nginx unavailable</html>'),
          fakeResponse(502, '<html>bad gateway</html>'),
          fakeResponse(502, '<html>still bad gateway</html>'),
        ],
      });

      let caught: Error | undefined;
      const p = deposit(ADDR, undefined, { network: Network.testnet }).catch((e: Error) => {
        caught = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(5000); // 1s + 3s backoffs
      await p;

      expect(caught).toBeDefined();
      expect(caught!.message).toContain('502');
      expect(caught!.message).not.toContain('Unexpected token');
      expect(caught!.message).toMatch(/request_id=[0-9a-f-]{36}/);
      expect(caught!.message).toContain('uncertain');
      expect(caught!.message).toContain('before submitting again');
      expect(callsTo('/api/claims', 'POST')).toHaveLength(3);
    });

    it('does not retry 400, 409, 429 (JSON or HTML), or 503 asset_unavailable; surfaces detail and 429 web link', async () => {
      // 429 JSON quota_exceeded
      setupMockFetch({
        postResponses: [
          fakeResponse(429, {
            error: 'quota_exceeded',
            detail: 'quota exceeded: cwbtc per-IP cooldown is 60 seconds',
          }),
        ],
      });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, asset: 'cwbtc' })).rejects.toThrow(
        /quota exceeded: cwbtc per-IP cooldown is 60 seconds/,
      );
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);

      // 429 HTML
      mockFetch.mockClear();
      setupMockFetch({ postResponses: [fakeResponse(429, '<html>Too Many Requests</html>')] });
      await expect(deposit(ADDR, undefined, { network: Network.testnet })).rejects.toThrow(/HTTP 429/);
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);

      // 503 JSON asset_unavailable
      mockFetch.mockClear();
      setupMockFetch({
        postResponses: [fakeResponse(503, { error: 'asset_unavailable', detail: 'cWBTC claims are not accepted' })],
      });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, asset: 'cwbtc' })).rejects.toThrow(
        /cWBTC claims are not accepted/,
      );
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);

      // 400 and 409
      for (const status of [400, 409]) {
        mockFetch.mockClear();
        setupMockFetch({
          postResponses: [fakeResponse(status, { error: 'invalid_request', detail: `err ${status}` })],
        });
        await expect(deposit(ADDR, undefined, { network: Network.testnet })).rejects.toThrow(
          new RegExp(`err ${status}`),
        );
        expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
      }
    });
  });

  describe('preflight, mock mode, and base URL resolution', () => {
    it('fails fast before POST when asset is missing from /api/config or config is unreachable', async () => {
      setupMockFetch({ config: { ...CONFIG_OK, assets: ['ckb'] } });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, asset: 'cwbtc' })).rejects.toThrow(
        /does not support asset "cwbtc"/,
      );
      expect(callsTo('/api/claims', 'POST')).toHaveLength(0);

      mockFetch.mockReset();
      mockFetch.mockRejectedValue(new Error('ECONNREFUSED'));
      await expect(deposit(ADDR, undefined, { network: Network.testnet })).rejects.toThrow(/faucet unreachable/);
      expect(callsTo('/api/claims', 'POST')).toHaveLength(0);
    });

    it('labels mock mode clearly and never logs a live explorer transaction link', async () => {
      setupMockFetch({ config: { mode: 'mock', explorer: null, assets: ['ckb', 'cwbtc'] } });
      await expect(deposit(ADDR, undefined, { network: Network.testnet })).resolves.toBe(TX_HASH);

      expect(logger.result).toHaveBeenCalledWith(expect.objectContaining({ mode: 'mock' }));
      const logs = (logger.info as jest.Mock).mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logs).toMatch(/Simulated/);
      expect(logs).not.toContain('pudge.explorer.nervos.org/transaction/');
      expect(logs).not.toContain('testnet.explorer.nervos.org/transaction/');
    });

    it('resolves base URL precedence: --faucet-url > OFFCKB_FAUCET_URL > default; strips trailing slashes; empty env ignored', async () => {
      process.env.OFFCKB_FAUCET_URL = 'http://127.0.0.1:3000/env/';
      await deposit(ADDR, undefined, { network: Network.testnet });
      expect(callsTo('http://127.0.0.1:3000/env/api/config')).toHaveLength(1);
      expect(callsTo('http://127.0.0.1:3000/env/api/claims', 'POST')).toHaveLength(1);

      mockFetch.mockClear();
      await deposit(ADDR, undefined, { network: Network.testnet, faucetUrl: 'http://127.0.0.1:4000/base///' });
      expect(callsTo('http://127.0.0.1:4000/base/api/claims', 'POST')).toHaveLength(1);
      expect(callsTo('http://127.0.0.1:3000')).toHaveLength(0);

      mockFetch.mockClear();
      process.env.OFFCKB_FAUCET_URL = '   ';
      await deposit(ADDR, undefined, { network: Network.testnet });
      expect(callsTo(`${DEFAULT_FAUCET_BASE_URL}/api/claims`, 'POST')).toHaveLength(1);
    });
  });

  describe('review boundary, diagnostic, and tx hash validation cases', () => {
    it('preserves definitive POST failure responses received at the deadline instead of reporting timeout', async () => {
      const realNow = performance.now();
      let offsetMs = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => realNow + offsetMs);

      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (init?.method === 'POST') {
          // Cross the 10s overall deadline right as the server delivers a definitive 429.
          offsetMs = 10_050;
          return fakeResponse(429, { error: 'quota_exceeded', detail: 'quota exceeded: monthly address limit' });
        }
        return fakeResponse(200, confirmedClaim());
      });

      let caught: Error | undefined;
      await deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        caught = e;
      });
      expect(caught).toBeDefined();
      expect(caught!.message).toContain('HTTP 429');
      expect(caught!.message).toContain('quota exceeded: monthly address limit');
      expect(caught!.message).not.toContain('timed out');
    });

    it('preserves definitive poll failure/rejected responses received at the deadline instead of timeout', async () => {
      const realNow = performance.now();
      let offsetMs = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => realNow + offsetMs);

      setupMockFetch();
      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (init?.method === 'POST') return fakeResponse(200, { id: 55, status: 'queued', deduped: false });
        offsetMs = 10_050;
        return fakeResponse(
          200,
          confirmedClaim({
            id: 55,
            status: 'failed',
            batch_status: 'rejected',
            rejection_reason: 'batch rejected on-chain',
          }),
        );
      });

      let caught: Error | undefined;
      await deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        caught = e;
      });
      expect(caught).toBeDefined();
      expect(caught!.message).toContain('batch rejected on-chain');
      expect(caught!.message).toContain('batch_status=rejected');
      expect(caught!.message).not.toContain('timed out');
    });

    it('includes request_id and uncertainty guidance when POST 200 lacks an integer claim id', async () => {
      setupMockFetch({ postResponses: [fakeResponse(200, { status: 'queued', deduped: false })] });
      let caught: Error | undefined;
      await deposit(ADDR, undefined, { network: Network.testnet }).catch((e: Error) => {
        caught = e;
      });
      expect(caught).toBeDefined();
      expect(caught!.message).toMatch(/request_id=[0-9a-f-]{36}/);
      expect(caught!.message).toContain('uncertain');
      expect(caught!.message).toContain('before submitting again');
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
    });

    it('uses a mock-specific timeout diagnostic without explorer links or payout language', async () => {
      jest.useFakeTimers();
      const mockBase = 'http://127.0.0.1:3999';
      setupMockFetch({
        config: { mode: 'mock', explorer: null, assets: ['ckb', 'cwbtc'] },
        polls: [fakeResponse(200, { status: 'queued', batch_status: null, tx_hash: '0xmock_1' })],
      });

      let caught: Error | undefined;
      const p = deposit(ADDR, undefined, {
        network: Network.testnet,
        faucetUrl: mockBase,
        timeout: 10,
      }).catch((e: Error) => {
        caught = e;
      });

      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(10_500);
      await p;

      expect(caught).toBeDefined();
      expect(caught!.message).toContain('claimId=123');
      expect(caught!.message).toContain('mock faucet');
      expect(caught!.message).toContain(mockBase);
      expect(caught!.message).toMatch(/logs|status endpoint/);
      expect(caught!.message).toContain('Do NOT submit a duplicate claim');
      expect(caught!.message).not.toContain('explorer.nervos.org');
      expect(caught!.message).not.toMatch(/may still pay out/i);
    });

    it('preserves HTTP status when response body read fails and does not retry non-retryable statuses', async () => {
      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (init?.method === 'POST') {
          return {
            status: 429,
            statusText: 'Too Many Requests',
            text: async () => {
              throw new Error('body stream reset');
            },
          };
        }
        return fakeResponse(200, confirmedClaim());
      });

      await expect(deposit(ADDR, undefined, { network: Network.testnet })).rejects.toThrow(/HTTP 429/);
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
    });

    it('treats unreadable HTTP 200 POST body as ambiguous: retries same request_id, then reports uncertainty', async () => {
      jest.useFakeTimers();
      const badBody = {
        status: 200,
        statusText: 'OK',
        text: async () => {
          throw new Error('stream interrupted');
        },
      };
      setupMockFetch({
        postResponses: [badBody, fakeResponse(200, { id: 321, status: 'queued', deduped: true })],
        polls: [fakeResponse(200, confirmedClaim({ id: 321 }))],
      });
      const p1 = deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 50 });
      const okAssertion = expect(p1).resolves.toBe(TX_HASH);
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1200); // 1s retry backoff
      await okAssertion;

      const postCalls = callsTo('/api/claims', 'POST');
      expect(postCalls).toHaveLength(2);
      expect((postCalls[0][1] as { body: string }).body).toBe((postCalls[1][1] as { body: string }).body);

      // Exhaustion case: every POST returns 200 with unreadable body.
      mockFetch.mockClear();
      setupMockFetch({ postResponses: [badBody] });
      let caught: Error | undefined;
      const p2 = deposit(ADDR, undefined, { network: Network.testnet }).catch((e: Error) => {
        caught = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(5000);
      await p2;
      expect(caught).toBeDefined();
      expect(caught!.message).toMatch(/request_id=[0-9a-f-]{36}/);
      expect(caught!.message).toContain('uncertain');
      expect(caught!.message).toContain('before submitting again');
      expect(callsTo('/api/claims', 'POST')).toHaveLength(3);
    });

    it('preserves HTTP 429 status even when its body hangs until the overall deadline', async () => {
      jest.useFakeTimers();
      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (init?.method === 'POST') {
          return { status: 429, statusText: 'Too Many Requests', text: () => new Promise(() => {}) };
        }
        return fakeResponse(200, confirmedClaim());
      });

      let caught: Error | undefined;
      const p = deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        caught = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(10_500);
      await p;

      expect(caught).toBeDefined();
      expect(caught!.message).toContain('HTTP 429');
      expect(caught!.message).toContain('Too Many Requests');
      expect(caught!.message).not.toContain('timed out submitting faucet claim');
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
    });

    it('counts unreadable HTTP 404 bodies toward the consecutive 404 cutoff', async () => {
      const broken404 = {
        status: 404,
        statusText: 'Not Found',
        text: async () => {
          throw new Error('404 body stream broken');
        },
      };
      mockFetch.mockImplementation(async (url: string) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (url.endsWith('/api/claims')) return fakeResponse(200, { id: 123, status: 'queued', deduped: false });
        return broken404;
      });

      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(
        /3 consecutive HTTP 404 responses/,
      );
      expect(callsTo('/api/claims/123')).toHaveLength(3);
    });

    it('rejects poll responses with mismatched claim id or asset identity', async () => {
      setupMockFetch({
        polls: [fakeResponse(200, confirmedClaim({ id: 999 }))],
      });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(
        /claim id mismatch: expected #123, got 999/,
      );
      expect(logger.result).not.toHaveBeenCalled();

      setupMockFetch({
        polls: [fakeResponse(200, confirmedClaim({ id: 123, asset: 'cwbtc' }))],
      });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(
        /asset mismatch/,
      );
      expect(logger.result).not.toHaveBeenCalled();
    });

    it('keeps mixed-outcome later rejection distinct with original request_id and uncertainty, and avoids post-deadline retry logs', async () => {
      jest.useFakeTimers();
      setupMockFetch({
        postResponses: [
          new Error('socket hang up'),
          fakeResponse(400, { error: 'invalid_request', detail: 'bad amount or address' }),
        ],
      });
      let mixedErr: Error | undefined;
      const p1 = deposit(ADDR, undefined, { network: Network.testnet }).catch((e: Error) => {
        mixedErr = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1200);
      await p1;
      expect(mixedErr).toBeDefined();
      expect(mixedErr!.message).toContain('HTTP 400');
      expect(mixedErr!.message).toContain('bad amount or address');
      expect(mixedErr!.message).toMatch(/original request_id=[0-9a-f-]{36}/);
      expect(mixedErr!.message).toContain('uncertain outcome');
      expect(mixedErr!.message).toContain('before submitting again');

      // Single-attempt 400 stays distinct (no uncertain-outcome language).
      mockFetch.mockClear();
      jest.useRealTimers();
      setupMockFetch({
        postResponses: [fakeResponse(400, { error: 'invalid_request', detail: 'first attempt bad input' })],
      });
      await expect(deposit(ADDR, undefined, { network: Network.testnet })).rejects.toThrow(/first attempt bad input/);
      await expect(deposit(ADDR, undefined, { network: Network.testnet })).rejects.not.toThrow(/uncertain outcome/);

      // Retryable 502 whose body hangs past overall deadline: retains 502 reason and never logs a retry.
      jest.useFakeTimers();
      (logger.info as jest.Mock).mockClear();
      mockFetch.mockClear();
      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (init?.method === 'POST') {
          return { status: 502, statusText: 'Bad Gateway', text: () => new Promise(() => {}) };
        }
        return fakeResponse(200, confirmedClaim());
      });
      let timeoutErr: Error | undefined;
      const p2 = deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        timeoutErr = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(10_500);
      await p2;
      expect(timeoutErr).toBeDefined();
      expect(timeoutErr!.message).toContain('502');
      expect(timeoutErr!.message).toContain('request_id=');
      expect(timeoutErr!.message).toContain('uncertain');
      const retryLogs = (logger.info as jest.Mock).mock.calls.filter((c) => String(c[0]).includes('retrying in'));
      expect(retryLogs).toHaveLength(0);
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
    });

    it('reports the initial POST status (or unknown if omitted) when first poll never yields a usable response', async () => {
      for (const [postStatus, expectedStatus] of [
        ['batched', 'status=batched'],
        [undefined, 'status=unknown'],
      ] as const) {
        jest.useFakeTimers();
        mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
          if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
          if (init?.method === 'POST') {
            return fakeResponse(200, {
              id: 77,
              ...(postStatus ? { status: postStatus } : {}),
              deduped: false,
            });
          }
          return new Promise(() => {}); // poll never yields a usable response
        });
        let caught: Error | undefined;
        const p = deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
          caught = e;
        });
        await jest.advanceTimersByTimeAsync(0);
        await jest.advanceTimersByTimeAsync(10_500);
        await p;
        expect(caught).toBeDefined();
        expect(caught!.message).toContain('claimId=77');
        expect(caught!.message).toContain(expectedStatus);
        jest.useRealTimers();
      }
    });

    it('enforces hard overall timeout with monotonic clock even if wall-clock Date.now jumps backward', async () => {
      jest.useFakeTimers();
      jest.spyOn(Date, 'now').mockImplementation(() => 1_000_000); // wall clock frozen/far behind
      setupMockFetch({ polls: [fakeResponse(200, { status: 'queued', batch_status: null })] });

      let caught: Error | undefined;
      const p = deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        caught = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(10_500);
      await p;
      expect(caught).toBeDefined();
      expect(caught!.message).toContain('timed out');
      expect(caught!.message).toContain('claimId=123');
    });

    it('rejects malformed or lossy identity fields on poll and POST ids', async () => {
      for (const overrides of [{ id: '123' }, { id: Number.MAX_SAFE_INTEGER + 1 }, { asset: 123 }, { asset: null }]) {
        jest.clearAllMocks();
        setupMockFetch({
          polls: [fakeResponse(200, confirmedClaim(overrides))],
        });
        await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(
          /mismatch/,
        );
        expect(logger.result).not.toHaveBeenCalled();
      }

      setupMockFetch({ postResponses: [fakeResponse(200, { id: Number.MAX_SAFE_INTEGER + 1 })] });
      await expect(deposit(ADDR, undefined, { network: Network.testnet })).rejects.toThrow(/missing safe integer id/);
    });

    it('validates supplied recipient address in poll response against requested recipient', async () => {
      setupMockFetch({ polls: [fakeResponse(200, confirmedClaim({ address: OTHER_ADDR }))] });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(
        /address mismatch/,
      );
      expect(logger.result).not.toHaveBeenCalled();

      setupMockFetch({ polls: [fakeResponse(200, confirmedClaim({ address: 123 as unknown as string }))] });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).rejects.toThrow(
        /address mismatch/,
      );

      setupMockFetch({ polls: [fakeResponse(200, confirmedClaim({ address: ADDR }))] });
      await expect(deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 })).resolves.toBe(TX_HASH);
    });

    it('rechecks monotonic deadline before returning confirmed success (delayed body)', async () => {
      const basePerf = performance.now();
      let offsetMs = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => basePerf + offsetMs);

      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (init?.method === 'POST') return fakeResponse(200, { id: 123, status: 'queued' });
        return {
          status: 200,
          statusText: 'OK',
          text: async () => {
            offsetMs = 10_500; // cross 10s overall deadline during body read
            return JSON.stringify(confirmedClaim());
          },
        };
      });

      let caught: Error | undefined;
      await deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        caught = e;
      });
      expect(caught).toBeDefined();
      expect(caught!.message).toContain('timed out');
      expect(caught!.message).toContain('status=confirmed');
      expect(caught!.message).toContain('already confirmed');
      expect(caught!.message).not.toContain('may still pay out');
      expect(logger.result).not.toHaveBeenCalled();
    });

    it('reports a clean pre-submission timeout when config consumes the budget without dispatching POST', async () => {
      const basePerf = performance.now();
      let offsetMs = 0;
      jest.spyOn(performance, 'now').mockImplementation(() => basePerf + offsetMs);

      mockFetch.mockImplementation(async (url: string) => {
        return {
          status: 200,
          statusText: 'OK',
          text: async () => {
            offsetMs = 10_500; // config body arrives after 10s deadline
            return JSON.stringify(CONFIG_OK);
          },
        };
      });

      let caught: Error | undefined;
      await deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        caught = e;
      });
      expect(caught).toBeDefined();
      expect(caught!.message).toContain('Pre-submission timeout');
      expect(caught!.message).toContain('No claim was submitted');
      expect(caught!.message).not.toMatch(/unknown error|uncertain/);
      expect(callsTo('/api/claims', 'POST')).toHaveLength(0);
    });

    it('does not describe a terminal failure status from submission as still paying out on timeout', async () => {
      jest.useFakeTimers();
      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        if (init?.method === 'POST') {
          return fakeResponse(200, { id: 123, status: 'failed', deduped: false });
        }
        return new Promise(() => {});
      });
      let caught: Error | undefined;
      const p = deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        caught = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(10_500);
      await p;
      expect(caught).toBeDefined();
      expect(caught!.message).toContain('status=failed');
      expect(caught!.message).toContain('terminal failure');
      expect(caught!.message).not.toContain('may still pay out');
    });

    it('reports current timeout cause instead of stale/unknown reason and skips backoff that cannot fit', async () => {
      jest.useFakeTimers();
      mockFetch.mockImplementation(async (url: string, init?: { method?: string }) => {
        if (url.endsWith('/api/config')) return fakeResponse(200, CONFIG_OK);
        return new Promise(() => {}); // POST hangs until overall timeout
      });
      let hangErr: Error | undefined;
      const p1 = deposit(ADDR, undefined, { network: Network.testnet, timeout: 10 }).catch((e: Error) => {
        hangErr = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(10_500);
      await p1;
      expect(hangErr).toBeDefined();
      expect(hangErr!.message).toContain('request_id=');
      expect(hangErr!.message).toContain('Last reason:');
      expect(hangErr!.message).not.toContain('unknown error');

      // Backoff (1s) larger than remaining budget (0.5s): never announce retry, keep 502 reason.
      mockFetch.mockClear();
      (logger.info as jest.Mock).mockClear();
      setupMockFetch({
        postResponses: [fakeResponse(502, '<html>bad gateway</html>')],
      });
      let shortErr: Error | undefined;
      const p2 = deposit(ADDR, undefined, { network: Network.testnet, timeout: 0.5 }).catch((e: Error) => {
        shortErr = e;
      });
      await jest.advanceTimersByTimeAsync(0);
      await jest.advanceTimersByTimeAsync(1_000);
      await p2;
      expect(shortErr).toBeDefined();
      expect(shortErr!.message).toContain('502');
      expect(shortErr!.message).toContain('request_id=');
      const retryLogs = (logger.info as jest.Mock).mock.calls.filter((c) => String(c[0]).includes('retrying in'));
      expect(retryLogs).toHaveLength(0);
      expect(callsTo('/api/claims', 'POST')).toHaveLength(1);
    });

    it('omits live balance/transfer instructions in mock cWBTC mode and labels progress as simulated', async () => {
      setupMockFetch({ config: { mode: 'mock', explorer: null, assets: ['ckb', 'cwbtc'] } });
      await expect(deposit(ADDR, '100', { network: Network.testnet, asset: 'cwbtc', pollIntervalMs: 5 })).resolves.toBe(
        TX_HASH,
      );
      const logs = (logger.info as jest.Mock).mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logs).toContain('Simulated cWBTC only');
      expect(logs).toContain('simulated confirmation');
      expect(logs).not.toContain('Check balance: offckb balance');
      expect(logs).not.toContain('offckb transfer');
      expect(logs).not.toContain('deposit only funds the address');
    });

    it.each([
      { isMock: false, txHash: TX_HASH, ok: true },
      { isMock: false, txHash: '0x1234', ok: false },
      { isMock: false, txHash: '0x' + 'zz'.repeat(32), ok: false },
      { isMock: false, txHash: '0x' + 'ab'.repeat(31), ok: false },
      { isMock: false, txHash: 'ab'.repeat(32), ok: false },
      { isMock: true, txHash: 'ab'.repeat(32), ok: true },
      { isMock: true, txHash: TX_HASH, ok: true },
      { isMock: true, txHash: '0xmock_1', ok: true },
      { isMock: true, txHash: '0x1234', ok: false },
      { isMock: true, txHash: '0xdeadbeef', ok: false },
    ])('validates confirmed tx_hash ($txHash) in isMock=$isMock', async ({ isMock, txHash, ok }) => {
      setupMockFetch({
        config: isMock ? { mode: 'mock', explorer: null, assets: ['ckb', 'cwbtc'] } : CONFIG_OK,
        polls: [fakeResponse(200, confirmedClaim({ tx_hash: txHash }))],
      });
      const p = deposit(ADDR, undefined, { network: Network.testnet, pollIntervalMs: 5 });
      if (ok) {
        await expect(p).resolves.toBe(txHash);
      } else {
        await expect(p).rejects.toThrow(/invalid tx_hash/);
        expect(logger.result).not.toHaveBeenCalled();
      }
    });

    it('mentions sender key prerequisite (--privkey-file / OFFCKB_PRIVATE_KEY) in cWBTC transfer hints', async () => {
      await expect(deposit(ADDR, '100', { network: Network.testnet, asset: 'cwbtc', pollIntervalMs: 5 })).resolves.toBe(
        TX_HASH,
      );
      const logs = (logger.info as jest.Mock).mock.calls.map((args) => args.join(' ')).join('\n');
      expect(logs).toContain('--privkey-file');
      expect(logs).toContain('OFFCKB_PRIVATE_KEY');
      expect(logs).toMatch(/Sender prerequisite/);
    });
  });

  describe('devnet miner deposits', () => {
    it('keeps devnet miner transfer path unchanged (and does not touch faucet HTTP)', async () => {
      mockValidateMainnetForkSigning.mockReturnValue(100n);

      await expect(deposit('ckt1receiver', '42', { network: Network.devnet })).resolves.toBe('0xdevnethash');

      expect(mockValidateMainnetForkSigning).toHaveBeenCalledWith(Network.devnet, expect.any(String));
      expect(mockTransfer).toHaveBeenCalledWith(
        expect.objectContaining({
          toAddress: 'ckt1receiver',
          amountInCKB: '42',
          rejectInputsAtOrBeforeBlock: 100n,
        }),
      );
      expect(mockFetch).not.toHaveBeenCalled();
      expect(logger.result).toHaveBeenCalledWith({
        command: 'deposit',
        network: Network.devnet,
        amount: '42',
        toAddress: 'ckt1receiver',
        txHash: '0xdevnethash',
      });
    });
  });
});
