import { randomUUID } from 'node:crypto';
import { ccc, ClientPublicTestnet } from '@ckb-ccc/core';
import { CKB } from '../sdk/ckb';
import { ckbDevnetMinerAccount } from '../cfg/account';
import { NetworkOption, Network } from '../type/base';
import { buildTestnetTxLink } from '../util/link';
import { validateNetworkOpt, validateTxHash } from '../util/validator';
import { Request } from '../util/request';
import { logger } from '../util/logger';
import { warnIfForkIndexerIsBehind } from '../devnet/readiness';
import { validateMainnetForkSigning } from '../util/fork-safety';

export type FaucetAsset = 'ckb' | 'cwbtc';

export interface DepositOptions extends NetworkOption {
  asset?: FaucetAsset;
  faucetUrl?: string;
  timeout?: number | string;
  proxyRpc?: boolean;
  /** Faucet status polling interval in milliseconds (default 2000). Mainly useful for tests. */
  pollIntervalMs?: number;
}

export const DEFAULT_FAUCET_BASE_URL = 'https://faucet-new.nervos.org';
const CKB_FAUCET_AMOUNTS = ['10000', '100000', '300000'] as const;
const CWBTC_FAUCET_AMOUNT = 100;
const CWBTC_AMOUNT_BASE = '10000000000'; // 100 cWBTC at 8 decimals
export const CWBTC_TYPE_ARGS = '0x9a1086531ed6dc69e0bd44cef5278e03faf3015b31aff60b08fb87663ce8507100000000';

const DEFAULT_TIMEOUT_SECONDS = 300;
const DEFAULT_POLL_INTERVAL_MS = 2000;
const CONFIG_REQUEST_TIMEOUT_MS = 10_000;
const POST_REQUEST_TIMEOUT_MS = 30_000;
const GET_REQUEST_TIMEOUT_MS = 15_000;
const POST_RETRY_BACKOFF_MS = [1000, 3000]; // up to 2 retries (3 attempts total) on ambiguous POST failures
const MAX_CONSECUTIVE_404S = 3;
const PUDGE_EXPLORER_BASE_URL = 'https://testnet.explorer.nervos.org';

const OFFCKB_VERSION = require('../../package.json').version as string;

class OverallDeadlineError extends Error {}
class PerRequestTimeoutError extends Error {}
class FaucetTerminalError extends Error {}
class BodyReadError extends Error {
  constructor(
    public readonly status: number,
    public readonly statusText: string,
    causeMessage: string,
  ) {
    super(`HTTP ${status} response body read failed: ${causeMessage}`);
  }
}

interface FaucetConfig {
  mode?: string;
  network?: string;
  explorer?: string | null;
  assets?: string[];
}

interface FaucetClaimStatus {
  id: number;
  asset?: string;
  address?: string;
  status: string;
  batch_status?: string | null;
  tx_hash?: string | null;
  rejection_reason?: string | null;
}

interface FaucetResponse {
  status: number;
  statusText: string;
  text: string;
  json: Record<string, unknown> | undefined;
  bodyUnreadable?: boolean;
}

export async function deposit(
  toAddress: string,
  amountInCKB?: string,
  opt: DepositOptions = { network: Network.devnet },
) {
  const network = opt.network;
  validateNetworkOpt(network);

  const asset = opt.asset ?? 'ckb';
  validateFaucetAsset(asset);

  if (network === 'testnet') {
    return depositFromTestnetFaucet(toAddress, amountInCKB, opt, asset);
  }

  if (asset === 'cwbtc') {
    throw new Error(
      'cWBTC faucet claims are only available on Pudge testnet (--network testnet --asset cwbtc). ' +
        'On devnet, issue local test tokens with `offckb udt issue <amount> --network devnet` instead (see `offckb udt issue --help`).',
    );
  }

  // deposit from devnet miner
  const ckb = new CKB({ network, isEnableProxyRpc: opt.proxyRpc ?? true });
  const privateKey = ckbDevnetMinerAccount.privkey;
  const rejectInputsAtOrBeforeBlock = await validateMainnetForkSigning(network, privateKey);
  await warnIfForkIndexerIsBehind(network);
  const txHash = await ckb.transfer({
    toAddress,
    privateKey,
    amountInCKB: amountInCKB as string,
    rejectInputsAtOrBeforeBlock,
  });
  logger.info('tx hash: ', txHash);
  logger.result({ command: 'deposit', network, amount: amountInCKB, toAddress, txHash });
  return txHash;
}

function validateFaucetAsset(asset: string): asserts asset is FaucetAsset {
  if (asset !== 'ckb' && asset !== 'cwbtc') {
    throw new Error(`invalid faucet asset "${asset}", must be "ckb" or "cwbtc"`);
  }
}

function resolveFaucetBaseUrl(opt: DepositOptions): string {
  let raw: string;
  if (opt.faucetUrl !== undefined) {
    raw = opt.faucetUrl.trim();
    if (!raw) {
      throw new Error('--faucet-url must not be empty');
    }
  } else {
    const envUrl = process.env.OFFCKB_FAUCET_URL?.trim();
    raw = envUrl ? envUrl : DEFAULT_FAUCET_BASE_URL;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`invalid faucet URL "${raw}": must be a valid http:// or https:// URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`invalid faucet URL "${raw}": protocol must be http: or https:`);
  }
  if (parsed.search || parsed.hash) {
    throw new Error(`invalid faucet base URL "${raw}": query strings and fragments are not supported`);
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${pathname}`;
}

function resolveTimeoutMs(opt: DepositOptions): number {
  const seconds = opt.timeout === undefined ? DEFAULT_TIMEOUT_SECONDS : Number(opt.timeout);
  if (!Number.isFinite(seconds) || seconds <= 0) {
    throw new Error(`invalid --timeout value "${opt.timeout}": must be a positive number of seconds`);
  }
  return seconds * 1000;
}

function resolvePollIntervalMs(opt: DepositOptions): number {
  const ms = opt.pollIntervalMs === undefined ? DEFAULT_POLL_INTERVAL_MS : Number(opt.pollIntervalMs);
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error(`invalid pollIntervalMs value "${opt.pollIntervalMs}": must be a positive number`);
  }
  return ms;
}

async function validateTestnetAddress(toAddress: string | undefined): Promise<string> {
  const trimmed = (toAddress ?? '').trim();
  if (!trimmed) {
    throw new Error('a recipient testnet address (ckt1...) is required for testnet deposits');
  }
  try {
    await ccc.Address.fromString(trimmed, new ClientPublicTestnet());
  } catch (error) {
    throw new Error(
      `invalid testnet recipient address "${trimmed}": ${(error as Error).message}. Expected a Pudge testnet address (ckt1...).`,
    );
  }
  return trimmed;
}

function validateFaucetAmount(
  asset: FaucetAsset,
  amountInput?: string,
): { amount: number; amountDisplay: string; amountBase: string } {
  if (asset === 'ckb') {
    const value = amountInput === undefined ? CKB_FAUCET_AMOUNTS[0] : String(amountInput);
    if (!(CKB_FAUCET_AMOUNTS as readonly string[]).includes(value)) {
      throw new Error(`testnet faucet supports fixed CKB claim tiers: 10000, 100000, 300000 (got "${value}")`);
    }
    const amount = Number(value);
    return { amount, amountDisplay: value, amountBase: value };
  }

  const value = amountInput === undefined ? '100' : String(amountInput);
  if (!/^\d+$/.test(value) || Number(value) !== CWBTC_FAUCET_AMOUNT) {
    throw new Error(`testnet cWBTC faucet only dispenses fixed 100 cWBTC claims (got "${value}")`);
  }
  return { amount: CWBTC_FAUCET_AMOUNT, amountDisplay: '100', amountBase: CWBTC_AMOUNT_BASE };
}

async function depositFromTestnetFaucet(
  rawToAddress: string,
  amountInput: string | undefined,
  opt: DepositOptions,
  asset: FaucetAsset,
): Promise<string> {
  const baseUrl = resolveFaucetBaseUrl(opt);
  const timeoutMs = resolveTimeoutMs(opt);
  const pollIntervalMs = resolvePollIntervalMs(opt);
  const toAddress = await validateTestnetAddress(rawToAddress);
  const { amount, amountDisplay, amountBase } = validateFaucetAmount(asset, amountInput);

  const deadline = performance.now() + timeoutMs;
  const webClaimUrl = `${baseUrl}/?asset=${asset}`;
  const assetLabel = asset === 'ckb' ? 'CKB' : 'cWBTC';

  logger.info(
    `Claiming ${amountDisplay} ${assetLabel} directly to ${toAddress} from ${baseUrl} (subject to standard faucet quotas).`,
  );

  const config = await fetchFaucetConfig(baseUrl, asset, deadline);
  const isMock = config.mode !== 'pudge-real' || config.explorer == null;

  const requestId = randomUUID();
  const body = JSON.stringify({ asset, address: toAddress, amount, request_id: requestId });
  const submission = await submitFaucetClaim(baseUrl, body, requestId, asset, webClaimUrl, deadline);
  const claimId = submission.claimId;

  logger.info(
    isMock
      ? `Mock faucet accepted simulated claim #${claimId}${submission.status ? ` (status: ${submission.status})` : ''}; waiting for simulated confirmation...`
      : `Faucet accepted claim #${claimId}${submission.status ? ` (status: ${submission.status})` : ''}; waiting for payout confirmation...`,
  );

  const result = await pollFaucetClaim(
    baseUrl,
    claimId,
    submission.status,
    requestId,
    asset,
    toAddress,
    pollIntervalMs,
    deadline,
    timeoutMs / 1000,
    isMock,
    webClaimUrl,
  );

  const txHash = result.tx_hash as string;

  logger.result({
    command: 'deposit',
    network: Network.testnet,
    source: 'pudge-faucet',
    asset,
    toAddress,
    amount: amountDisplay,
    amountBase,
    claimId,
    requestId,
    txHash,
    status: 'confirmed',
    mode: isMock ? 'mock' : 'pudge-real',
    ...(asset === 'cwbtc'
      ? {
          udtKind: 'xudt',
          udtTypeArgs: CWBTC_TYPE_ARGS,
          decimals: 8,
        }
      : {}),
  });

  if (isMock) {
    logger.info(
      `Simulated ${assetLabel} claim confirmed by mock faucet (mode=${config.mode ?? 'mock'}, no on-chain payout). Simulated tx_hash: ${txHash}`,
    );
  } else {
    logger.info(`Done, check ${buildTestnetTxLink(txHash)} for details.`);
  }

  if (asset === 'cwbtc') {
    if (isMock) {
      logger.info(
        `Simulated cWBTC only: no real testnet balance was credited and no on-chain transfer applies. For a real Pudge claim, cWBTC is an 8-decimal xUDT with type args ${CWBTC_TYPE_ARGS}.`,
      );
    } else {
      logger.info(
        `cWBTC is an 8-decimal xUDT (type args: ${CWBTC_TYPE_ARGS}). Your claim is ${amountBase} base units (100 cWBTC).`,
      );
      logger.info(`Check balance: offckb balance ${toAddress} --network testnet (udt[].balance is in raw base units).`);
      logger.info(
        `Transfer cWBTC (amount in base units, requires sender key): offckb transfer <toAddress> ${CWBTC_AMOUNT_BASE} --network testnet --udt-kind xudt --udt-type-args ${CWBTC_TYPE_ARGS} --privkey-file <sender-key-file>`,
      );
      logger.info(
        'Sender prerequisite: deposit only funds the address. To transfer afterwards, pass the receiving account private key via --privkey-file or OFFCKB_PRIVATE_KEY (preferred over --privkey; see README Accounts section).',
      );
      logger.info(
        'Tip: transferring UDT needs spare CKB for fees and cell capacity — claim some CKB as well on fresh accounts.',
      );
    }
  }

  return txHash;
}

function faucetHeaders(): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Faucet-Client': 'offckb',
    'User-Agent': `offckb/${OFFCKB_VERSION}`,
  };
}

function tryParseJson(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function truncateBody(text: string, max = 300): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/**
 * Races `run` (including its body reads) against a timer that aborts its signal.
 * Even if an underlying fetch or body stream ignores the signal, the caller never
 * waits past the granted budget. The timer is always cleared on settle.
 */
async function runWithBudget<T>(
  run: (signal: AbortSignal) => Promise<T>,
  budgetMs: number,
  isOverallBudget: boolean,
  label: string,
): Promise<T> {
  if (budgetMs <= 0) {
    throw new OverallDeadlineError(`overall timeout reached before ${label}`);
  }

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      if (isOverallBudget) {
        reject(new OverallDeadlineError(`overall timeout reached during ${label}`));
      } else {
        reject(new PerRequestTimeoutError(`${label} timed out`));
      }
    }, budgetMs);
  });

  try {
    return await Promise.race([run(controller.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function fetchFaucetResponse(
  url: string,
  method: 'GET' | 'POST',
  capMs: number,
  deadline: number,
  body?: string,
): Promise<FaucetResponse> {
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) {
    throw new OverallDeadlineError(`overall timeout reached before ${method} ${url}`);
  }
  const budgetMs = Math.min(capMs, remainingMs);
  const isOverallBudget = remainingMs <= capMs;

  let responseMeta: { status: number; statusText: string } | undefined;

  try {
    const result = await runWithBudget(
      async (signal) => {
        const res = await Request.fetch(url, {
          method,
          headers: faucetHeaders(),
          ...(body !== undefined ? { body } : {}),
          signal,
        });
        responseMeta = { status: res.status, statusText: res.statusText };
        try {
          const text = await res.text();
          return { status: res.status, statusText: res.statusText, text, bodyUnreadable: false };
        } catch (error) {
          throw new BodyReadError(res.status, res.statusText, (error as Error).message);
        }
      },
      budgetMs,
      isOverallBudget,
      `${method} ${url}`,
    );

    return { ...result, json: tryParseJson(result.text) };
  } catch (error) {
    // Headers were already received: never lose a known non-200 status to body errors or body timeouts.
    if (
      responseMeta &&
      responseMeta.status !== 200 &&
      (error instanceof BodyReadError ||
        error instanceof OverallDeadlineError ||
        error instanceof PerRequestTimeoutError)
    ) {
      return {
        status: responseMeta.status,
        statusText: responseMeta.statusText,
        text: '',
        json: undefined,
        bodyUnreadable: true,
      };
    }
    throw error;
  }
}

function isValidConfirmedTxHash(txHash: string, isMock: boolean): boolean {
  try {
    validateTxHash(txHash);
    return true;
  } catch {
    if (!isMock) return false;
    // Mock mode accepts reference mock_engine bare 64-hex digests or explicit 0xmock synthetic IDs.
    return /^[0-9a-fA-F]{64}$/.test(txHash) || /^0xmock[0-9a-zA-Z_-]+$/.test(txHash);
  }
}

function isRetryablePostStatus(res: FaucetResponse): boolean {
  if (res.status === 500 || res.status === 502 || res.status === 504) return true;
  // 503 is only retried when it is a non-JSON gateway/edge page; JSON 503 asset_unavailable is not.
  if (res.status === 503) return res.json === undefined;
  return false;
}

function formatHttpError(res: FaucetResponse): string {
  const code = typeof res.json?.error === 'string' ? (res.json.error as string) : undefined;
  const detail = typeof res.json?.detail === 'string' ? (res.json.detail as string) : undefined;
  const base = detail || (res.bodyUnreadable ? undefined : truncateBody(res.text)) || res.statusText || 'unknown error';
  const reason = res.bodyUnreadable && !detail ? `${base} (response body unavailable)` : base;
  return `HTTP ${res.status}${code ? ` (${code})` : ''}: ${reason}`;
}

async function fetchFaucetConfig(baseUrl: string, asset: FaucetAsset, deadline: number): Promise<FaucetConfig> {
  let res: FaucetResponse;
  try {
    res = await fetchFaucetResponse(`${baseUrl}/api/config`, 'GET', CONFIG_REQUEST_TIMEOUT_MS, deadline);
  } catch (error) {
    if (error instanceof OverallDeadlineError || performance.now() >= deadline) {
      throw new Error(`faucet unreachable at ${baseUrl}: GET /api/config timed out`);
    }
    throw new Error(`faucet unreachable at ${baseUrl} (GET /api/config failed: ${(error as Error).message})`);
  }

  if (res.status !== 200 || !res.json) {
    throw new Error(`faucet unreachable at ${baseUrl}: GET /api/config returned ${formatHttpError(res)}`);
  }

  const config = res.json as FaucetConfig;
  if (Array.isArray(config.assets) && !config.assets.includes(asset)) {
    throw new Error(
      `faucet at ${baseUrl} does not support asset "${asset}" (available assets: ${config.assets.join(', ') || 'none'})`,
    );
  }
  return config;
}

async function sleepWithBudget(ms: number, deadline: number): Promise<void> {
  const remainingMs = deadline - performance.now();
  if (remainingMs <= 0) throw new OverallDeadlineError('overall timeout reached during backoff');
  const sleepMs = Math.min(ms, remainingMs);
  const isOverallBudget = remainingMs <= ms;
  await new Promise<void>((resolve, reject) => {
    setTimeout(() => {
      if (isOverallBudget || performance.now() >= deadline) {
        reject(new OverallDeadlineError('overall timeout reached during backoff'));
      } else {
        resolve();
      }
    }, sleepMs);
  });
}

async function submitFaucetClaim(
  baseUrl: string,
  body: string,
  requestId: string,
  asset: FaucetAsset,
  webClaimUrl: string,
  deadline: number,
): Promise<{ claimId: number; status?: string }> {
  let lastFailure = 'unknown error';
  let earlierOutcomeUncertain = false;

  for (let attempt = 0; attempt <= POST_RETRY_BACKOFF_MS.length; attempt++) {
    if (performance.now() >= deadline) {
      if (attempt === 0) {
        throw new Error(
          `Pre-submission timeout: preflight consumed the overall timeout budget before any POST /api/claims request ` +
            `was dispatched (0 submission requests sent). No claim was submitted — it is safe to retry with a larger --timeout.`,
        );
      }
      throw new Error(
        `timed out submitting faucet claim (request_id=${requestId}) before the next retry attempt; ` +
          `last result: ${lastFailure}. Outcome is uncertain — check ${webClaimUrl} or faucet status/logs before retrying.`,
      );
    }

    let attemptReason: string | undefined;
    try {
      const res = await fetchFaucetResponse(`${baseUrl}/api/claims`, 'POST', POST_REQUEST_TIMEOUT_MS, deadline, body);
      if (res.status === 200) {
        const id = res.json?.id;
        if (typeof id === 'number' && Number.isSafeInteger(id) && id >= 0) {
          const status = typeof res.json?.status === 'string' ? res.json.status : undefined;
          return { claimId: id, status };
        }
        throw new FaucetTerminalError(
          `unexpected faucet POST /api/claims response (HTTP 200, missing safe integer id): ${truncateBody(res.text)} ` +
            `(request_id=${requestId}). Whether the claim was accepted is uncertain — do NOT assume it succeeded or failed. ` +
            `Check the existing request at ${webClaimUrl} or the faucet status/logs before submitting again.`,
        );
      }

      attemptReason = formatHttpError(res);
      lastFailure = attemptReason;
      if (!isRetryablePostStatus(res)) {
        if (earlierOutcomeUncertain) {
          throw new FaucetTerminalError(
            `faucet claim request rejected on a later attempt (${asset}): ${attemptReason} ` +
              `(original request_id=${requestId}). An earlier submission attempt had an uncertain outcome, and this later rejection ` +
              `does not establish its result — do NOT assume the claim succeeded or failed overall. ` +
              `Check the existing request_id=${requestId} at ${webClaimUrl} or faucet status/logs before submitting again.`,
          );
        }
        const quotaHint = res.status === 429 ? ` Shared quota/cooldown details and web claims: ${webClaimUrl}` : '';
        throw new FaucetTerminalError(`faucet claim request failed (${asset}): ${attemptReason}.${quotaHint}`);
      }
    } catch (error) {
      // Preserve definitive server/terminal failures before classifying deadline timeouts.
      if (error instanceof FaucetTerminalError) {
        throw error;
      }
      attemptReason = attemptReason ?? (error as Error).message;
      lastFailure = attemptReason;
      if (error instanceof OverallDeadlineError || performance.now() >= deadline) {
        throw new Error(
          `timed out submitting faucet claim (request_id=${requestId}) after waiting for the faucet response. ` +
            `Last reason: ${attemptReason}. The claim outcome is uncertain — do NOT submit a new request immediately; ` +
            `check ${webClaimUrl} or faucet status/logs manually.`,
        );
      }
    }

    // Reaching here means the attempt ended ambiguously (network error, timeout, 200 body failure, or 5xx).
    earlierOutcomeUncertain = true;

    const backoff = attempt < POST_RETRY_BACKOFF_MS.length ? POST_RETRY_BACKOFF_MS[attempt] : undefined;
    // Never announce or enter a backoff that cannot finish within the remaining overall budget.
    if (performance.now() >= deadline || (backoff !== undefined && deadline - performance.now() <= backoff)) {
      throw new Error(
        `timed out submitting faucet claim after attempt ${attempt + 1} (request_id=${requestId}). ` +
          `Last reason: ${attemptReason ?? lastFailure}. The claim outcome is uncertain — do NOT submit a duplicate request; ` +
          `check the existing request at ${webClaimUrl} or faucet status/logs manually.`,
      );
    }

    if (attempt < POST_RETRY_BACKOFF_MS.length) {
      const backoffMs = POST_RETRY_BACKOFF_MS[attempt];
      logger.info(
        `Faucet claim POST attempt ${attempt + 1} failed transiently (${lastFailure}); retrying in ${backoffMs}ms with same request_id...`,
      );
      try {
        await sleepWithBudget(backoffMs, deadline);
      } catch {
        throw new Error(
          `timed out submitting faucet claim during retry backoff (request_id=${requestId}, last reason: ${lastFailure}). ` +
            `The claim outcome is uncertain — check ${webClaimUrl} or faucet status/logs manually before retrying.`,
        );
      }
    }
  }

  throw new Error(
    `faucet claim request failed after ${POST_RETRY_BACKOFF_MS.length + 1} attempts (${asset}): ${lastFailure} ` +
      `(request_id=${requestId}). Whether the claim was accepted by the server is uncertain — ` +
      `do NOT assume it succeeded or failed. ` +
      `Check the existing request at ${webClaimUrl} or the faucet status/logs before submitting again.`,
  );
}

async function pollFaucetClaim(
  baseUrl: string,
  claimId: number,
  initialStatus: string | undefined,
  requestId: string,
  asset: FaucetAsset,
  expectedToAddress: string,
  pollIntervalMs: number,
  deadline: number,
  timeoutSeconds: number,
  isMock: boolean,
  webClaimUrl: string,
): Promise<FaucetClaimStatus> {
  const expectedLockHash = (await ccc.Address.fromString(expectedToAddress, new ClientPublicTestnet())).script.hash();
  let lastStatus: string | undefined = initialStatus;
  let lastBatchStatus: string | null | undefined;
  let lastTxHash: string | undefined;
  let consecutive404 = 0;

  const buildTimeoutError = () => {
    const state = `claimId=${claimId}, requestId=${requestId}, status=${lastStatus ?? 'unknown'}, batch_status=${lastBatchStatus ?? 'null'}`;
    if (isMock) {
      return new Error(
        `mock faucet claim simulation timed out after ${timeoutSeconds}s (${state}). ` +
          `Simulated claims do not settle on-chain and no payout occurs. Do NOT submit a duplicate claim — ` +
          `check the configured mock faucet's status endpoint or server logs (${baseUrl}, claim #${claimId}) manually.`,
      );
    }
    const txInfo = lastTxHash ? `, tx_hash=${lastTxHash}` : '';
    const outcomeNote =
      lastStatus === 'confirmed'
        ? `Last observed status was already confirmed (${state}${txInfo}) but arrived after the --timeout budget — ` +
          `do NOT submit a duplicate claim; verify the transaction at ${PUDGE_EXPLORER_BASE_URL} instead.`
        : lastStatus === 'failed' || lastBatchStatus === 'rejected'
          ? `Last observed status is a terminal failure (${state}) — no payout is expected from this claim and no duplicate claim should be submitted. ` +
            `Check ${webClaimUrl} for details.`
          : `The claim may still be pending or pay out — do NOT submit a duplicate claim. ` +
            `Check ${webClaimUrl} and ${PUDGE_EXPLORER_BASE_URL} manually.`;
    return new Error(
      `faucet claim confirmation timed out after ${timeoutSeconds}s (${state}${txInfo}). ${outcomeNote}`,
    );
  };

  while (true) {
    if (performance.now() >= deadline) throw buildTimeoutError();

    try {
      const res = await fetchFaucetResponse(
        `${baseUrl}/api/claims/${claimId}`,
        'GET',
        GET_REQUEST_TIMEOUT_MS,
        deadline,
      );
      if (res.status === 404) {
        consecutive404 += 1;
        if (consecutive404 >= MAX_CONSECUTIVE_404S) {
          throw new FaucetTerminalError(
            `faucet claim #${claimId} not found after ${consecutive404} consecutive HTTP 404 responses (requestId=${requestId}). ` +
              `Check ${webClaimUrl} or the faucet logs.`,
          );
        }
      } else if (res.status === 200) {
        consecutive404 = 0;
        const data = res.json as unknown as FaucetClaimStatus | undefined;
        if (!data || typeof data.status !== 'string') {
          logger.info(`Ignoring malformed faucet status response for claim #${claimId}; retrying...`);
        } else {
          if (data.id !== undefined && (!Number.isSafeInteger(data.id) || data.id !== claimId)) {
            throw new FaucetTerminalError(
              `faucet status response claim id mismatch: expected #${claimId}, got ${JSON.stringify(data.id)} (requestId=${requestId})`,
            );
          }
          if (data.asset !== undefined && data.asset !== asset) {
            throw new FaucetTerminalError(
              `faucet status response asset mismatch for claim #${claimId}: expected ${asset}, got ${JSON.stringify(data.asset)} (requestId=${requestId})`,
            );
          }
          if (data.address !== undefined) {
            let addressMatches = false;
            if (typeof data.address === 'string') {
              try {
                const receivedAddress = await ccc.Address.fromString(data.address, new ClientPublicTestnet());
                addressMatches = receivedAddress.script.hash() === expectedLockHash;
              } catch {
                addressMatches = false;
              }
            }
            if (!addressMatches) {
              throw new FaucetTerminalError(
                `faucet status response address mismatch for claim #${claimId}: expected recipient ${expectedToAddress}, got ${JSON.stringify(data.address)} (requestId=${requestId})`,
              );
            }
          }
          if (data.status !== lastStatus || (data.batch_status ?? null) !== (lastBatchStatus ?? null)) {
            logger.info(`Claim #${claimId} status: ${data.status}, batch_status: ${data.batch_status ?? 'null'}`);
          }
          lastStatus = data.status;
          lastBatchStatus = data.batch_status ?? null;
          if (typeof data.tx_hash === 'string') lastTxHash = data.tx_hash;

          const isTerminal =
            data.batch_status === 'rejected' || data.status === 'confirmed' || data.status === 'failed';
          const isSuccess = isTerminal && data.batch_status !== 'rejected' && data.status === 'confirmed';

          if (isSuccess) {
            const validTxHash = typeof data.tx_hash === 'string' && isValidConfirmedTxHash(data.tx_hash, isMock);
            if (!validTxHash) {
              throw new FaucetTerminalError(
                `faucet reported claim #${claimId} confirmed with invalid tx_hash ${JSON.stringify(data.tx_hash)} ` +
                  `for ${isMock ? 'mock' : 'real'} mode (requestId=${requestId})`,
              );
            }
            // Recheck monotonic deadline right before committing success (timer may not have fired yet).
            if (performance.now() >= deadline) throw buildTimeoutError();
            return data;
          }
          if (isTerminal) {
            const reason = data.rejection_reason ? `, rejection_reason: ${data.rejection_reason}` : '';
            throw new FaucetTerminalError(
              `faucet claim #${claimId} failed (status=${data.status}, batch_status=${data.batch_status ?? 'null'}${reason}, requestId=${requestId})`,
            );
          }
        }
      } else {
        consecutive404 = 0;
        logger.info(`Transient faucet status check error (HTTP ${res.status}) for claim #${claimId}; will retry...`);
      }
    } catch (error) {
      // Preserve definitive server/terminal failures before classifying deadline timeouts.
      if (error instanceof FaucetTerminalError) throw error;
      if (error instanceof OverallDeadlineError || performance.now() >= deadline) throw buildTimeoutError();
      consecutive404 = 0;
      logger.info(`Transient faucet status check error for claim #${claimId}: ${(error as Error).message}`);
    }

    try {
      await sleepWithBudget(pollIntervalMs, deadline);
    } catch {
      throw buildTimeoutError();
    }
  }
}
