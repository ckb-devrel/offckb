import accountConfig from '../../account/account.json';
import { ccc } from '@ckb-ccc/core';
import { readSettings } from '../cfg/setting';
import { readForkState } from '../devnet/fork';
import { warnIfForkIndexerIsBehind } from '../devnet/readiness';
import { Network } from '../type/base';
import { logger } from '../util/logger';

const BALANCE_QUERY_CONCURRENCY = 10;
const BALANCE_QUERY_TIMEOUT_MS = 10000;

export interface AccountsOptions {
  network?: Network;
  withBalance?: boolean;
  showPrivateKeys?: boolean;
  hidePrivateKeys?: boolean;
}

// The built-in dev keys are public test keys (see account/keys), so print them by default
// on a local devnet and on Testnet. Mainnet and Mainnet forks encode the same locks as real
// `ckb1` addresses, so keep the keys behind an explicit --show-private-keys there.
export function shouldShowPrivateKeys(options: AccountsOptions, usesMainnetAddresses: boolean): boolean {
  if (options.hidePrivateKeys) return false;
  if (options.showPrivateKeys) return true;
  return !usesMainnetAddresses;
}

// Its message is safe to show, unlike the messages of other errors (see describeBalanceError).
class BalanceQueryError extends Error {}

function createClient(rpcUrl: string, usesMainnetAddresses: boolean): ccc.Client {
  // ccc's own HTTP transport leaves its abort timer running when a request fails, which keeps
  // the CLI open until the timeout. The raw response goes back to ccc, which checks its id.
  const transport = {
    request: async (payload: unknown) => {
      const response = await fetch(rpcUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(BALANCE_QUERY_TIMEOUT_MS),
      });
      const body = await response.text();
      if (!response.ok) throw new BalanceQueryError(`HTTP status ${response.status}`);
      const message = JSON.parse(body);
      // ccc would read an empty quantity as 0. Balance queries only call get_cells_capacity.
      const capacity = message?.result?.capacity;
      if (message?.error == null && !(typeof capacity === 'string' && /^0x[0-9a-f]+$/i.test(capacity))) {
        throw new BalanceQueryError('no valid capacity in the RPC response; the indexer may not be ready');
      }
      return message;
    },
  };
  const config = { url: rpcUrl, fallbacks: [], transport };
  return usesMainnetAddresses ? new ccc.ClientPublicMainnet(config) : new ccc.ClientPublicTestnet(config);
}

// Error messages can contain the RPC URL, which may hold credentials or an API key, or raw
// response data. Balance errors end up in logs and exported results, so only name the cause.
function describeBalanceError(error: unknown): string {
  if (error instanceof BalanceQueryError) return error.message;
  const { name, code, cause } = Object(error) as { name?: unknown; code?: unknown; cause?: { code?: unknown } };
  if (name === 'TimeoutError') return 'request timed out';
  if (typeof cause?.code === 'string') return `connection failed (${cause.code})`;
  if (name === 'TypeError') return 'request failed; check the RPC URL in the settings';
  if (typeof code === 'number') return `RPC error ${code}`;
  return 'invalid RPC response';
}

type AccountBalance = { spendableCkb: string } | { balanceError: string };

async function queryBalance(client: ccc.Client, script: ccc.Script): Promise<AccountBalance> {
  try {
    return { spendableCkb: ccc.fixedPointToString(await client.getBalanceSingle(script)) };
  } catch (error) {
    return { balanceError: describeBalanceError(error) };
  }
}

async function queryBalances(client: ccc.Client, scripts: ccc.Script[]): Promise<AccountBalance[]> {
  const balances: AccountBalance[] = [];
  for (let start = 0; start < scripts.length; start += BALANCE_QUERY_CONCURRENCY) {
    const batch = scripts.slice(start, start + BALANCE_QUERY_CONCURRENCY);
    balances.push(...(await Promise.all(batch.map((script) => queryBalance(client, script)))));
  }
  return balances;
}

export async function accounts(options: AccountsOptions = {}) {
  const network = options.network ?? Network.devnet;
  const settings = readSettings();
  const fork = network === Network.devnet ? readForkState(settings.devnet.configPath) : null;
  const usesMainnetAddresses = network === Network.mainnet || fork?.source === 'mainnet';
  const showPrivateKeys = shouldShowPrivateKeys(options, usesMainnetAddresses);
  const client = createClient(settings[network].rpcUrl, usesMainnetAddresses);
  const context = fork ? `DEVNET (fork of ${fork.source.toUpperCase()})` : network.toUpperCase();
  const readiness = fork ? await warnIfForkIndexerIsBehind(Network.devnet) : undefined;
  const isForkIndexerReady =
    readiness?.ready === true && readiness.indexerTip != null && readiness.indexerLag === BigInt(0);
  if (fork && options.withBalance && !isForkIndexerReady) {
    throw new Error(
      'Cannot read account balances: the forked devnet is not RPC-ready or its indexer has not caught up. ' +
        'Check `offckb devnet info`.',
    );
  }

  logger.warn([
    '#### All Accounts are for test and develop only  ####'.toUpperCase(),
    "#### DON'T use these accounts on Mainnet         ####".toUpperCase(),
    '#### Otherwise You will lose your money          ####'.toUpperCase(),
    '',
  ]);

  if (network !== Network.devnet) {
    logger.warn(
      'The private keys of these accounts are public, so anyone can spend what they hold. Never send real funds to them.',
    );
    logger.info([`Print account list for ${context}. OffCKB does not fund these accounts on public networks.`, '']);
  } else if (fork) {
    logger.info([
      `Print account list for ${context}. Addresses use the source-chain prefix.`,
      'Forked devnets do not include the standard offckb genesis allocation; funds come from fork-mined cellbase cells.',
      'Run `offckb devnet info` before trusting balances while the indexer catches up.',
      '',
    ]);
  } else {
    logger.info([
      'Print account list, each account is funded with 42_000_000_00000000 capacity in the devnet genesis block.',
      '',
    ]);
  }

  const scripts = accountConfig.map((account) => ccc.Script.from(account.lockScript as ccc.ScriptLike));
  // A fork reports balances even without --with-balance once its indexer has caught up.
  const balances = options.withBalance || isForkIndexerReady ? await queryBalances(client, scripts) : [];
  const balanceErrors = balances.flatMap((balance) => ('balanceError' in balance ? [balance.balanceError] : []));
  if (balanceErrors.length > 0 && (!options.withBalance || balanceErrors.length === balances.length)) {
    throw new Error(`Failed to query account balances on ${context}: ${balanceErrors[0]}`);
  }

  const resolvedAccounts = accountConfig.map((account, index) => ({
    index,
    address: ccc.Address.fromScript(scripts[index], client).toString(),
    ...balances[index],
    ...(showPrivateKeys ? { privkey: account.privkey } : {}),
    pubkey: account.pubkey,
    lockArg: account.lockScript.args,
    lockScript: account.lockScript,
  }));

  const accountDetails = resolvedAccounts.map((account) => {
    return [
      `- "#": ${account.index}`,
      `address: ${account.address}`,
      ...('spendableCkb' in account ? [`spendable_ckb: ${account.spendableCkb}`] : []),
      ...('balanceError' in account ? [`spendable_ckb: unavailable (${account.balanceError})`] : []),
      ...(showPrivateKeys ? [`privkey: ${account.privkey}`] : []),
      `pubkey: ${account.pubkey}`,
      `lock_arg: ${account.lockArg}`,
      'lockScript:',
      `    codeHash: ${account.lockScript.codeHash}`,
      `    hashType: ${account.lockScript.hashType}`,
      `    args: ${account.lockScript.args}`,
      '',
    ];
  });

  accountDetails.forEach((details, _index) => {
    logger.info(details);
  });

  if (!showPrivateKeys && usesMainnetAddresses && !options.hidePrivateKeys) {
    logger.info(
      `Private keys are hidden by default on ${fork ? 'a Mainnet fork' : 'Mainnet'}. Use --show-private-keys only in a trusted local terminal.`,
    );
  }
  if (balanceErrors.length > 0) {
    logger.warn(
      `Failed to query the balance of ${balanceErrors.length} of ${balances.length} accounts on ${context}; they are reported as unavailable, not as 0.`,
    );
  }
  logger.result({ command: 'accounts', context, forked: Boolean(fork), accounts: resolvedAccounts });
  return resolvedAccounts;
}
