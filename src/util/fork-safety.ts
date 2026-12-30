import accountConfig from '../../account/account.json';
import { ckbDevnetMinerAccount } from '../cfg/account';
import { readSettings } from '../cfg/setting';
import { ForkState, MAINNET_FORK_KEY_WARNING, readForkState } from '../devnet/fork';
import { MAINNET_GENESIS_HASH } from '../scripts/const';
import { Network } from '../type/base';
import { callJsonRpc } from './json-rpc';
import { normalizePrivKey } from './validator';
import { logger } from './logger';

export interface MainnetForkOverrideOptions {
  allowExternalKeyOnMainnetFork?: boolean;
  allowMainnetReplayRisk?: boolean;
}

/**
 * Map the deprecated --allow-mainnet-replay-risk flag (0.4.9) onto its
 * replacement so scripts written against the old name keep working.
 */
export function resolveMainnetForkOverride<T extends MainnetForkOverrideOptions>(options: T): T {
  if (options.allowMainnetReplayRisk) {
    logger.warn('`--allow-mainnet-replay-risk` is deprecated; use `--allow-external-key-on-mainnet-fork` instead.');
    options.allowExternalKeyOnMainnetFork = true;
  }
  return options;
}

function normalizePrivkeyForComparison(key: string): string | null {
  try {
    // Use the exact same normalization as CKB signer construction (strips quotes,
    // whitespace and 0x prefix, validates 32-byte hex) so quoted keys cannot bypass checks.
    return normalizePrivKey(key).toLowerCase();
  } catch {
    return null;
  }
}

const BUILT_IN_DEV_KEYS = new Set(
  [...accountConfig.map((account) => account.privkey), ckbDevnetMinerAccount.privkey].map((key) =>
    normalizePrivKey(key).toLowerCase(),
  ),
);

/**
 * Returns true when the resolved private key itself is one of OffCKB's publicly
 * known built-in development keys, regardless of how it was supplied
 * (default, --privkey, --privkey-file, or OFFCKB_PRIVATE_KEY) or quote wrapping.
 */
export function isBuiltInDevKey(privateKey: string): boolean {
  if (!privateKey) return false;
  const normalized = normalizePrivkeyForComparison(privateKey);
  return normalized != null && BUILT_IN_DEV_KEYS.has(normalized);
}

export function warnIfMainnetForkSigning(network: Network, privateKey: string): void {
  if (!readMainnetForkState(network)) return;

  logMainnetForkSigningWarning(privateKey);
}

/**
 * Fail closed before a Mainnet-fork transfer is constructed or signed.
 * Returns the copied-chain tip so the transaction layer can reject inputs
 * created at or before the fork boundary after input selection.
 */
export function validateMainnetForkSigning(
  network: Network,
  privateKey: string,
  allowExternalKeyOnMainnetFork = false,
): bigint | undefined {
  const fork = readMainnetForkState(network);
  if (!fork) return undefined;

  logMainnetForkSigningWarning(privateKey);
  if (!isBuiltInDevKey(privateKey) && !allowExternalKeyOnMainnetFork) {
    throw new Error(
      'Refusing to sign with a non-built-in private key on a Mainnet fork. ' +
        'Use --allow-external-key-on-mainnet-fork only after verifying that no copied Mainnet input will be selected.',
    );
  }
  if (fork.forkBlockNumber == null) {
    throw new Error(
      'Mainnet fork boundary metadata is missing. Restart or recreate the fork before signing so input origins can be verified.',
    );
  }
  try {
    const blockNumber = BigInt(fork.forkBlockNumber);
    if (blockNumber < BigInt(0)) throw new Error('negative block number');
    return blockNumber;
  } catch {
    throw new Error(`Invalid Mainnet fork boundary metadata: ${fork.forkBlockNumber}`);
  }
}

/**
 * Returns the first of the devnet RPC URLs that answers, after checking that it is a
 * Mainnet fork. A real Mainnet node may be running there instead, for example the one the
 * fork was copied from. It has the same genesis, and its cells created after the fork
 * height would pass the input check. So both the Mainnet genesis and
 * permanent_difficulty_in_dummy are required: offckb enables this setting on every fork
 * (see patchDevSpecForFork), and Mainnet does not have it.
 *
 * This tells a fork from a real Mainnet node, but not one Mainnet fork from another.
 * Errors leave out the URL and the cause because they may contain credentials.
 */
export async function findMainnetForkRpc(rpcUrls: string[]): Promise<string> {
  for (const rpcUrl of rpcUrls) {
    let consensus: { genesis_hash?: string; permanent_difficulty_in_dummy?: boolean } | null;
    try {
      consensus = await callJsonRpc(rpcUrl, 'get_consensus', [], 5000);
    } catch {
      continue;
    }
    if (consensus?.genesis_hash !== MAINNET_GENESIS_HASH || consensus.permanent_difficulty_in_dummy !== true) {
      throw new Error(
        'Refusing to sign: the node at the devnet RPC URL is not a Mainnet fork and may be a real Mainnet node. ' +
          'Stop it and start the fork with `offckb node`.',
      );
    }
    return rpcUrl;
  }
  throw new Error(
    'Refusing to sign: could not check that the node at the devnet RPC URL is a Mainnet fork. ' +
      'Make sure the fork is running (`offckb node`).',
  );
}

function readMainnetForkState(network: Network): ForkState | null {
  if (network !== Network.devnet) return null;
  const settings = readSettings();
  const fork = readForkState(settings.devnet.configPath);
  return fork?.source === 'mainnet' ? fork : null;
}

function logMainnetForkSigningWarning(privateKey: string): void {
  logger.warn([
    'MAINNET FORK REPLAY RISK: CKB transactions have no chain id.',
    'A transaction spending cells copied from Mainnet can also be valid on Mainnet.',
    MAINNET_FORK_KEY_WARNING,
  ]);
  if (!isBuiltInDevKey(privateKey)) {
    logger.warn('A non-built-in private key is being used on a Mainnet fork. Verify every input before signing.');
  }
}
