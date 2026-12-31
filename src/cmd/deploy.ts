import { firstDeploymentMode } from '../deploy/mode';
import { batchResult, BatchFailure } from '../deploy/results';
import { NetworkOption, Network } from '../type/base';
import path from 'path';
import fs from 'fs';
import { deployerAccount } from '../cfg/account';
import { isAbsolutePath } from '../util/fs';
import { validateNetworkOpt } from '../util/validator';
import { deployBinaries, saveArtifacts } from '../deploy';
import { MAX_DEPLOY_ARTIFACT_BYTES, selectDeployArtifacts } from '../deploy/artifacts';
import { computeMinCellCapacityShannons, formatShannonsInCkb } from '../deploy/capacity';
import { confirm } from '@inquirer/prompts';
import { logger } from '../util/logger';
import { resolvePrivateKey } from '../util/private-key';
import { warnIfForkIndexerIsBehind } from '../devnet/readiness';
import { isBuiltInDevKey, validateMainnetForkSigning } from '../util/fork-safety';

export interface DeployOptions extends NetworkOption {
  reserved?: ReadonlySet<string>;
  target?: string;
  output?: string;
  privkey?: string | null;
  privkeyFile?: string | null;
  typeId?: boolean;
  yes?: boolean;
  allowExternalKeyOnMainnetFork?: boolean;
  bytecodeOnly?: boolean;
  failOnEmpty?: boolean;
  only?: string[];
  exclude?: string[];
}

function isInteractiveTerminal(): boolean {
  const isJsonMode = typeof logger.isJsonMode === 'function' && logger.isJsonMode();
  return Boolean(process.stdin.isTTY && process.stdout.isTTY) && !process.env.CI && !isJsonMode;
}

/**
 * Anchors a deploy target against cwd without lexical `..` collapse (preserving POSIX `symlink/..`
 * traversal), except Windows drive-relative targets like `C:build\\foo.bc` which require drive-aware resolution.
 */
export function resolveDeployTargetPath(
  target: string,
  cwd: string = process.cwd(),
  platform: NodeJS.Platform = process.platform,
): string {
  const p = platform === 'win32' ? path.win32 : path.posix;
  if (p.isAbsolute(target)) return target;
  if (platform === 'win32' && /^[A-Za-z]:/.test(target)) {
    return p.resolve(cwd, target);
  }
  return cwd + p.sep + target;
}

export async function deploy(
  opt: DeployOptions = { network: Network.devnet, typeId: false, target: './', output: './deployment' },
) {
  const network = opt.network as Network;
  if (network === Network.mainnet)
    throw new Error('Mainnet requires offckb contract prepare, review, sign and submit.');
  validateNetworkOpt(network);

  // we use deployerAccount to deploy contract by default
  const privateKey = resolvePrivateKey(opt, deployerAccount.privkey);
  const usingBuiltInKey = isBuiltInDevKey(privateKey);

  if (network === Network.testnet && usingBuiltInKey) {
    logger.warn([
      '⚠️  TESTNET BUILT-IN DEV KEY RISK:',
      '   The private key is a publicly known OffCKB built-in development key, even if passed via --privkey/--privkey-file.',
      '   ANYONE can spend your deployed code cells or upgrade your Type ID script with this key!',
      '   Use a dedicated testnet key (--privkey or --privkey-file) for real testnet deployments.',
      '   Pass --yes to explicitly confirm this risk in non-interactive or automated environments.',
    ]);
    if (!opt.yes && !isInteractiveTerminal()) {
      throw new Error(
        'Refusing to deploy to Testnet with a built-in public development key in non-interactive mode. ' +
          'Pass --yes to explicitly confirm this risk, or supply a dedicated testnet key via --privkey/--privkey-file.',
      );
    }
  }

  const rejectInputsAtOrBeforeBlock = validateMainnetForkSigning(
    network,
    privateKey,
    opt.allowExternalKeyOnMainnetFork,
  );
  await warnIfForkIndexerIsBehind(network);
  const targetFolder = opt.target ?? './';
  const output = opt.output ?? './deployment';

  const outputFolder = isAbsolutePath(output) ? output : path.resolve(process.cwd(), output);
  const binFilesOrFolder = resolveDeployTargetPath(targetFolder);
  const { selected: binPaths, skipped } = selectDeployArtifacts(binFilesOrFolder, {
    bytecodeOnly: opt.bytecodeOnly,
    only: opt.only,
    exclude: opt.exclude,
  });

  if (skipped.length > 0) {
    logger.info(`⏭️ Skipped ${skipped.length} file(s):`);
    for (const item of skipped) {
      const line = `   - ${path.basename(item.path)}: ${item.reason}`;
      if (item.sizeBytes != null && item.sizeBytes > MAX_DEPLOY_ARTIFACT_BYTES) {
        logger.warn(line);
      } else {
        logger.info(line);
      }
    }
  }

  if (binPaths.length === 0) {
    const message = 'No deployable contract artifacts selected. Nothing to deploy.';
    const result = { network, ...batchResult([], skipped.length) };
    if (opt.failOnEmpty) throw new BatchFailure(new Error(message), result);
    logger.warn(message);
    logger.result({ command: 'deploy', outcome: 'empty', ...result });
    return;
  }

  const enableTypeId = await firstDeploymentMode(network, outputFolder, binPaths, { ...opt, directoryRun: true });
  // Estimate minimum full Cell capacity using standard secp256k1 lock (20-byte args = 61 CKB overhead)
  // plus Type ID script (32-byte args = 65 CKB extra overhead) when --type-id is enabled.
  const previewLock = { args: '0x' + '00'.repeat(20) };
  const previewType = enableTypeId ? { args: '0x' + '00'.repeat(32) } : undefined;
  const estimatedMinCapacities = binPaths.map((binPath) =>
    computeMinCellCapacityShannons(previewLock, previewType, BigInt(fs.statSync(binPath).size)),
  );
  const totalEstimatedMinCapacity = estimatedMinCapacities.reduce((sum, value) => sum + value, BigInt(0));

  const contractsList = binPaths.map(
    (binPath, i) =>
      `   📄 ${path.basename(binPath)} (min cell capacity ~${formatShannonsInCkb(estimatedMinCapacities[i])})`,
  );
  logger.info([
    `🚀 Preparing to deploy ${binPaths.length} contract(s):`,
    ...contractsList,
    '',
    `   📊 Total estimated minimum Cell capacity (incl. lock/type structure): ${formatShannonsInCkb(totalEstimatedMinCapacity)}`,
    `   ℹ️  Actual output capacity, transaction fees and required input capacity exceed data-only sizes.`,
    `   📁 Deployment artifacts will be saved to: ${outputFolder}`,
    `   🌐 Network: ${network}`,
    `   🔑 Using ${usingBuiltInKey ? 'built-in public dev' : 'custom'} private key`,
    `   🔄 Type ID: ${enableTypeId ? 'enabled (upgradable)' : 'disabled (immutable)'}`,
  ]);

  // ask user to confirm the deployment
  if (!opt.yes) {
    const res = await confirm({
      message:
        network === Network.testnet && usingBuiltInKey
          ? 'Deploy to Testnet with a public built-in key (anyone can spend/upgrade these cells)?'
          : 'Are you sure you want to deploy these contracts?',
    });

    if (!res) {
      logger.info('Deployment cancelled.');
      logger.result({
        command: 'deploy',
        network,
        outcome: 'cancelled',
        ...batchResult([], skipped.length, 0, binPaths.length),
      });
      return;
    }
  }

  try {
    const results = await deployBinaries(
      outputFolder,
      binPaths,
      privateKey,
      enableTypeId,
      {
        network,
        firstOnly: enableTypeId && !opt.typeId,
        skipped: skipped.length,
        reserved: opt.reserved ?? new Set(),
        privkeyFile: opt.privkeyFile,
      },
      rejectInputsAtOrBeforeBlock,
    );

    logger.info('');
    // record the deployed contract infos
    if (Array.isArray(results)) await saveArtifacts(outputFolder, results, network);
    const releases = Array.isArray(results)
      ? results.map((r) => ({
          id: r.deploymentOptions.name,
          status: 'confirmed',
          txHash: r.deploymentRecipe.cellRecipes[0].txHash,
        }))
      : results.releases;
    const result = batchResult(releases, skipped.length);
    logger.info(
      Object.entries(result.counts)
        .map(([name, count]) => name + ' ' + count)
        .join(' · '),
    );
    if (result.counts.failed)
      throw new BatchFailure(new Error('Batch contains unavailable deployments. Run contract status.'), {
        network,
        ...result,
      });
    logger.result({ command: 'deploy', network, outcome: 'completed', ...result });
  } catch (error) {
    if (error instanceof BatchFailure && error.details.releases.length)
      logger.warn(
        (error.details.stoppedAt
          ? 'Batch stopped at ' + error.details.stoppedAt + '. '
          : error.details.cleanupErrors
            ? 'Batch completed with lock cleanup errors. '
            : 'Batch completed with unavailable results. ') +
          'Recorded transactions: ' +
          error.details.releases.map((r) => r.id + ' ' + r.status + ' ' + r.txHash).join(', '),
      );
    throw error;
  }
}
