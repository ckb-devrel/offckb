import { DeploymentOptions, generateDeploymentTomlInPath } from './toml';
import {
  DeploymentRecipe,
  generateDeploymentMigrationFileInPath,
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
import { samePoint } from './release';
import { checkDirectoryMode } from './mode';
import { TYPE_ID_SCRIPT } from '../scripts/const';
import { AmbiguousHistoryError, findReceipt, Receipt } from './prepare';
import { nextMigration, scriptFor, withOutputLock, Workspace } from './workspace';
import { batchResult, BatchFailure, BatchRelease, SubmissionProgress } from './results';
import { assertDistinctTargets, claimReceipt, runDeployments } from './commands';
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

export async function saveArtifacts(
  artifactsPath: string,
  results: DeployedInterfaceType[],
  network: Network,
  onReplaced?: () => void,
) {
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
    const folder = getMigrationFolderPath(artifactsPath, result.deploymentOptions.name, network);
    const migrationPath = path.join(folder, nextMigration(folder));
    generateDeploymentMigrationFileInPath(result.deploymentRecipe, migrationPath);
    const { name, scriptsInfo } = getScriptInfoFrom(result.deploymentRecipe);
    deployedScriptsInfo[name] = scriptsInfo;
    logger.info(`- ✅ Successfully saved artifacts for ${result.deploymentOptions.name}`);
  }

  const scriptInfoFilePath = path.join(artifactsPath, 'scripts.json');
  generateScriptInfoJsonFile(network, deployedScriptsInfo, scriptInfoFilePath, { onReplaced });
  logger.info(`- 📄 Script info file generated: ${scriptInfoFilePath}`);
  logger.info('');
  logger.info('🎉 All deployment artifacts saved successfully!');
}

export function checkForkOutput(network: Network, output: string) {
  const fork = network === Network.devnet && readForkState(readSettings().devnet.configPath);
  if (fork && fs.lstatSync(path.join(output, 'deployments.json'), { throwIfNoEntry: false }))
    throw new Error('Use a separate --output directory for fork deployments.');
  return !!fork;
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
  if (!checkForkOutput(network, outputFolder))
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
  const releases: BatchRelease[] = [];
  const summary = () => ({ network, ...batchResult(releases, context.skipped ?? 0) });
  const execute = async (ws: Workspace) => {
    if (fs.existsSync(ws.file('deployments.json')))
      throw new Error('Use a separate --output directory for fork deployments.');
    const selected = binPaths.map((file) => ({ file, name: path.basename(file), id: path.basename(file) }));
    assertDistinctTargets(ws, selected);
    const claims = new Set<string>();
    const repairs = new Map<string, Receipt>();
    const scriptFile = ws.file('scripts.json');
    for (const item of selected) {
      const prior = forkReceipt(outputFolder, item.file, network, enableTypeId, context.firstOnly);
      const { dir } = ws.preflightExport(network, item.name);
      const toml = path.join(dir, 'deployment.toml');
      const existingToml = fs.lstatSync(toml, { throwIfNoEntry: false });
      if (!prior && existingToml) {
        throw new Error(
          `Fork deployment.toml for ${item.name} has no matching migration. Preserve the records and reconcile them against the fork before deploying, or use a fresh --output directory.`,
        );
      }
      if (prior) claimReceipt(claims, prior);
      const exported = ws.scripts[network];
      if (prior) {
        for (const [key, other] of Object.entries(exported)) {
          if (key === item.name || !other) continue;
          const sameType =
            prior.type_id &&
            other.hashType === 'type' &&
            typeof other.codeHash === 'string' &&
            other.codeHash.toLowerCase() === prior.type_id;
          const sameCell = other.cellDeps?.some((dep) => {
            const point = dep?.cellDep?.outPoint;
            return point && samePoint(point, prior.tx_hash, prior.index);
          });
          if (sameCell || sameType)
            throw new Error(
              `Duplicate deployment ownership for ${item.name} and fork export ${key}. Reconcile the records before deploying.`,
            );
        }
      }
      const matching = Object.keys(exported).filter((key) => ws.nameKey(key) === ws.nameKey(item.name));
      if (!matching.length && prior?.type_id && prior.data_hash === ccc.hashCkb(fs.readFileSync(item.file))) {
        repairs.set(item.id, prior);
      } else if (existingToml) {
        // Repairs only replace scripts.json. Deployments rewrite the binding in place.
        fs.accessSync(toml, fs.constants.W_OK);
      }
      if (matching.length) {
        const actual = exported[item.name];
        const expected = prior && scriptFor(prior);
        if (
          matching.length !== 1 ||
          !actual ||
          !expected ||
          actual.codeHash !== expected.codeHash ||
          actual.hashType !== expected.hashType ||
          (actual.dataHash !== undefined && actual.dataHash !== expected.dataHash) ||
          actual.cellDeps?.length !== 1 ||
          actual.cellDeps[0]?.cellDep?.depType !== 'code' ||
          !actual.cellDeps[0].cellDep.outPoint ||
          !samePoint(actual.cellDeps[0].cellDep.outPoint, prior.tx_hash, prior.index)
        )
          throw new Error(
            'Fork export for ' +
              item.name +
              ' has no matching migration. Preserve the records and reconcile them or use a fresh --output directory.',
          );
      }
    }
    let progress: SubmissionProgress = {};
    let withdraw: string | undefined;
    const ckb = new CKB({
      network,
      onBroadcast(txHash) {
        // The predecessor may be spent even if the RPC reply never arrives.
        if (withdraw) generateScriptInfoJsonFile(network, {}, scriptFile, { withdraw });
        progress.txHash = txHash;
        progress.status = 'uncertain';
      },
    });
    // Check every repair before submitting siblings and again at publication.
    for (const { file, id } of selected) {
      const receipt = repairs.get(id);
      if (receipt) await verifyForkRepair(ckb, file, receipt);
    }
    for (const { file, id } of selected) {
      progress = {};
      let published: BatchRelease | undefined;
      withdraw = enableTypeId && ws.scripts[network][id] ? id : undefined;
      try {
        const receipt = repairs.get(id);
        if (receipt) {
          await verifyForkRepair(ckb, file, receipt);
          generateScriptInfoJsonFile(network, { [id]: scriptFor(receipt) }, scriptFile, {
            onReplaced: () => {
              published = { id, status: 'unchanged', txHash: receipt.tx_hash };
            },
          });
          logger.info('Restored fork export for ' + id + ' without sending a transaction.');
        } else {
          const result = await deployBinary(
            outputFolder,
            file,
            privateKey,
            enableTypeId,
            ckb,
            rejectInputsAtOrBeforeBlock,
            context.firstOnly,
            progress,
          );
          await saveArtifacts(outputFolder, [result], network, () => {
            published = { id, status: 'confirmed', txHash: progress.txHash };
          });
        }
        if (published) releases.push(published);
      } catch (error) {
        const remaining = selected.length - releases.length - 1;
        const reason = error instanceof Error ? error.message : String(error);
        if (published) {
          releases.push(published);
          throw new BatchFailure(
            new Error(
              `Fork export for ${id} was replaced but sync or cleanup failed. Check scripts.json and the fork before any further deployment. ${reason}`,
            ),
            {
              network,
              stoppedAt: id,
              cleanupErrors: ['scripts.json: ' + reason],
              ...batchResult(releases, context.skipped ?? 0, 0, remaining),
            },
          );
        }
        if (progress.status) releases.push({ id, status: progress.status, txHash: progress.txHash, usable: false });
        let cause = error;
        if (progress.status === 'uncertain' || progress.status === 'pending') {
          cause = new Error(
            `Fork submission ${progress.status}. Check ${progress.txHash} on the fork before retrying. ${reason}`,
          );
        } else if (progress.status === 'confirmed' && enableTypeId) {
          cause = new Error(
            `Confirmed fork transaction ${progress.txHash}. Verify its migration was saved before rerunning with --target ${JSON.stringify(file)} --type-id and the same --output to restore a missing export. ${reason}`,
          );
        }
        throw new BatchFailure(cause, {
          network,
          stoppedAt: id,
          ...batchResult(releases, context.skipped ?? 0, progress.status ? 0 : 1, remaining),
        });
      }
    }
    return { network, releases };
  };
  return withOutputLock(
    outputFolder,
    execute,
    (cleanupErrors) =>
      new BatchFailure(
        new Error('Fork deployment finished but output lock cleanup failed. ' + cleanupErrors.join(' ')),
        { ...summary(), cleanupErrors },
      ),
  );
}

async function verifyForkRepair(ckb: CKB, file: string, receipt: Receipt) {
  const point = ccc.OutPoint.from({ txHash: receipt.tx_hash, index: receipt.index });
  const cell = await ckb.confirmedLiveCell(point);
  const type = cell?.cellOutput.type;
  if (
    !cell ||
    !cell.outPoint.eq(point) ||
    !type ||
    type.codeHash !== TYPE_ID_SCRIPT.script.codeHash ||
    type.hashType !== 'type' ||
    type.hash() !== receipt.type_id ||
    ccc.hashCkb(cell.outputData) !== receipt.data_hash ||
    ccc.hashCkb(fs.readFileSync(file)) !== receipt.data_hash
  )
    throw new Error(
      'Cannot restore fork export for ' + receipt.name + ': check the confirmed live Type ID Cell and build.',
    );
}

function forkReceipt(output: string, bin: string, network: Network, typeId: boolean, firstOnly = false) {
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
  return prior;
}

export async function deployBinary(
  outputFolder: string,
  binPath: string,
  privateKey: HexString,
  enableTypeId: boolean,
  ckb: CKB,
  rejectInputsAtOrBeforeBlock?: bigint,
  firstOnly = false,
  progress: SubmissionProgress = {},
): Promise<{
  deploymentRecipe: DeploymentRecipe;
  deploymentOptions: DeploymentOptions;
}> {
  const bin = await readFileToUint8Array(binPath);
  const contractName = path.basename(binPath);

  const upgrade = forkReceipt(outputFolder, binPath, ckb.network, enableTypeId, firstOnly)?.type_id;
  const result = !enableTypeId
    ? await ckb.deployScript(bin, privateKey, rejectInputsAtOrBeforeBlock)
    : upgrade
      ? await ckb.upgradeTypeIdScript(outputFolder, contractName, bin, privateKey, rejectInputsAtOrBeforeBlock)
      : await ckb.deployNewTypeIDScript(bin, privateKey, rejectInputsAtOrBeforeBlock);

  if (progress.txHash && progress.txHash !== result.txHash)
    throw new Error('Unexpected transaction hash from fork RPC.');
  progress.txHash = result.txHash;
  progress.status = 'pending';
  logger.info(`contract ${contractName} deployed, tx hash:`, result.txHash);
  logger.info('wait for tx confirmed on-chain...');
  await ckb.waitForTxConfirm(result.txHash);
  progress.status = 'confirmed';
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
