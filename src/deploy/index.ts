import { DeploymentOptions, generateDeploymentTomlInPath } from './toml';
import {
  DeploymentRecipe,
  generateDeploymentMigrationFileInPath,
  getFormattedMigrationDate,
  getMigrationFolderPath,
  Migration,
} from './migration';
import { readFileToUint8Array, isAbsolutePath, getBinaryFilesFromPath } from '../util/fs';
import path from 'path';
import fs from 'fs';
import { Network } from '../type/base';
import { CKB } from '../sdk/ckb';
import { readSettings } from '../cfg/setting';
import { readForkState } from '../devnet/fork';
import { checkDirectoryMode } from './mode';
import { AmbiguousHistoryError, findReceipt } from './prepare';
import { runDeployments } from './commands';
import { HexString } from '../type/base';
import { ccc } from '@ckb-ccc/core';
import { MyScriptsRecord } from '../scripts/type';
import { getScriptInfoFrom } from '../scripts/util';
import { generateScriptInfoJsonFile } from './script';
import { logger } from '../util/logger';
import { computeDataOccupiedCapacityShannons, computeMinCellCapacityShannons, formatShannonsInCkb } from './capacity';

export type DeployBinaryReturnType = ReturnType<typeof deployBinary>;
export type UnwrapPromise<T> = T extends Promise<infer U> ? U : T;
export type DeployedInterfaceType = UnwrapPromise<DeployBinaryReturnType>;

export function getToDeployBinsPath(userOffCKBConfigPath: string) {
  const fileContent = fs.readFileSync(userOffCKBConfigPath, 'utf-8');
  const match = fileContent.match(/contractBinFolder:\s*['"]([^'"]+)['"]/);
  if (match && match[1]) {
    const contractBinFolderValue = match[1];
    const folderPath = path.dirname(userOffCKBConfigPath);
    const binFileOrFolderPath = isAbsolutePath(contractBinFolderValue)
      ? contractBinFolderValue
      : path.resolve(folderPath, contractBinFolderValue);

    const bins = getBinaryFilesFromPath(binFileOrFolderPath);
    return bins;
  } else {
    logger.info('contractBinFolder value not found in offckb.config.ts');
    return [];
  }
}

export async function saveArtifacts(artifactsPath: string, results: DeployedInterfaceType[], network: Network) {
  if (results.length === 0) {
    logger.info('📦 No artifacts to save.');
    return;
  }

  logger.info(`📦 Saving deployment artifacts for ${results.length} contract(s)...`);

  if (!fs.existsSync(artifactsPath)) {
    fs.mkdirSync(artifactsPath, { recursive: true });
  }
  const deployedScriptsInfo: MyScriptsRecord = {};
  for (const result of results) {
    logger.info(`- 📄 Saving artifacts for ${result.deploymentOptions.name}...`);
    const tomlPath = path.join(artifactsPath, network, result.deploymentOptions.name, 'deployment.toml');
    generateDeploymentTomlInPath(result.deploymentOptions, tomlPath);
    const migrationPath = path.join(
      artifactsPath,
      network,
      result.deploymentOptions.name,
      'migrations',
      `${getFormattedMigrationDate()}.json`,
    );
    generateDeploymentMigrationFileInPath(result.deploymentRecipe, migrationPath);
    const { name, scriptsInfo } = getScriptInfoFrom(result.deploymentRecipe);
    deployedScriptsInfo[name] = scriptsInfo;
    logger.info(`- ✅ Successfully saved artifacts for ${result.deploymentOptions.name}`);
  }

  const scriptInfoFilePath = path.join(artifactsPath, 'scripts.json');
  generateScriptInfoJsonFile(network, deployedScriptsInfo, scriptInfoFilePath);
  logger.info(`- 📄 Script info file generated: ${scriptInfoFilePath}`);
  logger.info('');
  logger.info('🎉 All deployment artifacts saved successfully!');
}

export async function deployBinaries(
  outputFolder: string,
  binPaths: string[],
  privateKey: HexString,
  enableTypeId: boolean,
  context: {
    network: Network;
    reserved: ReadonlySet<string>;
    privkeyFile?: string | null;
    skipped?: number;
    firstOnly?: boolean;
  },
  rejectInputsAtOrBeforeBlock?: bigint,
) {
  const { network, reserved } = context;
  const fork = network === Network.devnet && readForkState(readSettings().devnet.configPath);
  if (!fork)
    return runDeployments(
      binPaths,
      'deploy',
      {
        network,
        output: outputFolder,
        typeId: enableTypeId,
        privkeyFile: context.privkeyFile,
        skipped: context.skipped,
        firstOnly: context.firstOnly,
      },
      privateKey,
      reserved,
      true,
    );
  // Forked chains need the SDK's copied-input and ancestry checks.
  if (fs.existsSync(path.join(outputFolder, 'deployments.json')))
    throw new Error('Use a separate --output directory for fork deployments.');
  // Check every history before the first SDK call. A later mismatch must
  // never strand earlier transactions without their deployment receipts.
  for (const bin of binPaths) forkUpgrade(outputFolder, bin, network, enableTypeId, context.firstOnly);
  const ckb = new CKB({ network });
  const results: DeployedInterfaceType[] = [];
  for (const bin of binPaths) {
    const result = await deployBinary(
      outputFolder,
      bin,
      privateKey,
      enableTypeId,
      ckb,
      rejectInputsAtOrBeforeBlock,
      context.firstOnly,
    );
    results.push(result);
  }
  return results;
}

function forkUpgrade(output: string, bin: string, network: Network, typeId: boolean, firstOnly = false) {
  const name = path.basename(bin);
  let prior;
  try {
    const dir = fs.lstatSync(getMigrationFolderPath(output, name, network), { throwIfNoEntry: false });
    if (dir && !dir.isDirectory()) throw new Error('Linked or invalid migrations directory');
    prior = findReceipt('inspect', name, { output, network });
    // The SDK chooses its own migration. Require the same outpoint and mode
    // before any member of this batch is allowed to spend a Cell.
    const sdk = Migration.find(output, name, network)?.cellRecipes[0];
    if (
      prior
        ? !sdk ||
          sdk.txHash !== prior.tx_hash ||
          Number(sdk.index) !== prior.index ||
          (sdk.typeId ?? null) !== (prior.type_id ?? null)
        : sdk
    )
      throw new Error('SDK migration mismatch');
  } catch (error) {
    const reason = error instanceof AmbiguousHistoryError ? 'Ambiguous deployment history.' : (error as Error).message;
    throw new Error(
      'Cannot verify fork history for ' +
        name +
        ': ' +
        reason +
        ' Preserve the original records and use a fresh --output directory for a new deployment.',
    );
  }
  checkDirectoryMode(name, prior && !!prior.type_id, typeId, firstOnly);
  return !!prior?.type_id;
}

export async function deployBinary(
  outputFolder: string,
  binPath: string,
  privateKey: HexString,
  enableTypeId: boolean,
  ckb: CKB,
  rejectInputsAtOrBeforeBlock?: bigint,
  firstOnly = false,
): Promise<{
  deploymentRecipe: DeploymentRecipe;
  deploymentOptions: DeploymentOptions;
}> {
  const bin = await readFileToUint8Array(binPath);
  const contractName = path.basename(binPath);

  const upgrade = forkUpgrade(outputFolder, binPath, ckb.network, enableTypeId, firstOnly);
  const result = !enableTypeId
    ? await ckb.deployScript(bin, privateKey, rejectInputsAtOrBeforeBlock)
    : upgrade
      ? await ckb.upgradeTypeIdScript(outputFolder, contractName, bin, privateKey, rejectInputsAtOrBeforeBlock)
      : await ckb.deployNewTypeIDScript(bin, privateKey, rejectInputsAtOrBeforeBlock);

  logger.info(`contract ${contractName} deployed, tx hash:`, result.txHash);
  logger.info('wait for tx confirmed on-chain...');
  await ckb.waitForTxConfirm(result.txHash);
  logger.info('tx committed.');

  const txHash = result.txHash;
  const typeIdScript = result.typeId;
  const index = result.scriptOutputCellIndex;
  const tx = result.tx;
  const dataByteLen = BigInt(tx.outputsData[+index].slice(2).length / 2);
  const dataShannonLen = computeDataOccupiedCapacityShannons(dataByteLen);
  const occupiedCapacity = '0x' + dataShannonLen.toString(16);
  const outputCell = tx.outputs[+index];
  const minCellCapacityShannons = computeMinCellCapacityShannons(outputCell.lock, outputCell.type, dataByteLen);
  const minCellCapacity = '0x' + minCellCapacityShannons.toString(16);
  const cellCapacityShannons = BigInt(outputCell.capacity);
  const cellCapacity = '0x' + cellCapacityShannons.toString(16);
  const estimatedFeeShannons = typeof tx.estimateFee === 'function' ? BigInt(tx.estimateFee(ckb.feeRate)) : undefined;

  logger.info([
    `📊 Deployment capacity and fee summary for ${contractName}:`,
    `   - Data-only occupied capacity: ${formatShannonsInCkb(dataShannonLen)} (legacy field, excludes Cell structure)`,
    `   - Full Cell minimum capacity (data + capacity/lock${enableTypeId ? '/type' : ''} script): ${formatShannonsInCkb(minCellCapacityShannons)}`,
    `   - Actual output Cell capacity: ${formatShannonsInCkb(cellCapacityShannons)}`,
    ...(estimatedFeeShannons != null
      ? [`   - Estimated transaction fee: ${formatShannonsInCkb(estimatedFeeShannons)}`]
      : []),
  ]);

  if (enableTypeId && typeIdScript == null) {
    throw new Error('type id script is null while enableTypeId is true.');
  }
  const typeIdScriptHash = enableTypeId ? ccc.Script.from(typeIdScript!).hash() : undefined;

  // todo: handle multiple cell recipes?
  return {
    deploymentOptions: {
      name: contractName,
      binFilePath: binPath,
      enableTypeId: enableTypeId,
      lockScript: tx.outputs[+index].lock,
    },
    deploymentRecipe: {
      cellRecipes: [
        {
          name: contractName,
          txHash,
          index: '0x' + index.toString(16),
          occupiedCapacity,
          minCellCapacity,
          cellCapacity,
          dataHash: ccc.hashCkb(tx.outputsData[+index]),
          typeId: typeIdScriptHash,
        },
      ],
      depGroupRecipes: [],
    },
  };
}
