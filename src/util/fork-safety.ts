import accountConfig from '../../account/account.json';
import { ckbDevnetMinerAccount } from '../cfg/account';
import { readSettings } from '../cfg/setting';
import { ForkState, readForkState } from '../devnet/fork';
import { Network } from '../type/base';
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
    'Use only built-in dev keys and fork-mined cells unless you explicitly accept that risk.',
  ]);
  if (!isBuiltInDevKey(privateKey)) {
    logger.warn('A non-built-in private key is being used on a Mainnet fork. Verify every input before signing.');
  }
}
