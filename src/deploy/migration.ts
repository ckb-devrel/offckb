import { Network } from '../type/base';
import path, { dirname } from 'path';
import fs from 'fs';
import { HexNumber } from '../type/base';
import { logger } from '../util/logger';

export interface CellRecipe {
  name: string;
  txHash: string;
  index: HexNumber;
  /** Legacy data-only occupied capacity (data bytes * 10^8 shannons), kept for compatibility. */
  occupiedCapacity: HexNumber;
  /** Full minimum Cell capacity including capacity field, lock script, optional type script and data. */
  minCellCapacity?: HexNumber;
  /** Actual capacity assigned to the deployed output Cell, in shannons. */
  cellCapacity?: HexNumber;
  dataHash: string;
  typeId?: string;
}

export interface DepGroupRecipe {
  name: string;
  txHash: string;
  index: HexNumber;
  dataHash: string;
  occupiedCapacity: HexNumber;
}

export interface DeploymentRecipe {
  cellRecipes: CellRecipe[];
  depGroupRecipes: DepGroupRecipe[];
}

export interface MigrationJson {
  cell_recipes: {
    name: string;
    tx_hash: string;
    index: number;
    occupied_capacity: number; // data-only shannons; CKB blocksize limit keeps it below Number.MAX_SAFE_INTEGER
    min_cell_capacity?: string; // full Cell minimum capacity in shannons (decimal string; data + capacity/lock/type)
    cell_capacity?: string; // actual output Cell capacity in shannons (decimal string)
    data_hash: string;
    type_id?: string;
  }[];
  dep_group_recipes: {
    name: string;
    tx_hash: string;
    index: number;
    data_hash: string;
    occupied_capacity: number; // CKB blocksize limit is 500k, so it should be impossible to have a cell occupied data larger than Number.MAX_SAFE_INTEGER which is 9007,1992,5474,0991
  }[];
}

export class Migration {
  static find(baseFolder: string, scriptName: string, network: Network = Network.devnet) {
    const filePath = getMigrationFolderPath(baseFolder, scriptName, network);
    const migrationFile = getNewestMigrationFile(filePath);
    if (migrationFile == null) return null;

    return readDeploymentMigrationFile(migrationFile);
  }

  static isDeployed(baseFolder: string, scriptName: string, network: Network = Network.devnet) {
    const deploymentReceipt = Migration.find(baseFolder, scriptName, network);
    if (deploymentReceipt == null) return false;

    return true;
  }

  static isDeployedWithTypeId(baseFolder: string, scriptName: string, network: Network = Network.devnet) {
    const isDeployed = this.isDeployed(baseFolder, scriptName, network);
    if (isDeployed === false) return false;

    const deploymentReceipt = Migration.find(baseFolder, scriptName, network)!;
    const typeId = deploymentReceipt.cellRecipes[0].typeId;
    if (typeId == null) return false;

    return true;
  }
}

export function generateDeploymentMigrationFileInPath(deploymentRecipe: DeploymentRecipe, outputFilePath: string) {
  const cellRecipes = deploymentRecipe.cellRecipes;
  const depGroupRecipes = deploymentRecipe.depGroupRecipes;
  const jsonString = JSON.stringify(deploymentRecipeToJson({ cellRecipes, depGroupRecipes }), null, 2);
  if (!fs.existsSync(dirname(outputFilePath))) {
    fs.mkdirSync(dirname(outputFilePath), { recursive: true });
  }
  fs.writeFileSync(outputFilePath, jsonString);
  logger.info(`- Migration json file ${outputFilePath} generated successfully.`);
}

export function readDeploymentMigrationFile(filePath: string): DeploymentRecipe {
  const jsonString = fs.readFileSync(filePath, 'utf-8');
  const data: MigrationJson = JSON.parse(jsonString);
  return deploymentRecipeFromJson(data);
}

export function getFormattedMigrationDate(): string {
  const now = new Date();

  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0'); // Months are zero-based
  const day = String(now.getDate()).padStart(2, '0');
  const hours = String(now.getHours()).padStart(2, '0');
  const minutes = String(now.getMinutes()).padStart(2, '0');
  const seconds = String(now.getSeconds()).padStart(2, '0');

  return `${year}-${month}-${day}-${hours}${minutes}${seconds}`;
}

export function getMigrationFolderPath(baseFolder: string, scriptName: string, network: Network) {
  return path.resolve(baseFolder, `${network}/${scriptName}/migrations`);
}

export function compareMigrationFiles(a: string, b: string) {
  return path.basename(a).split('.json')[0].localeCompare(path.basename(b).split('.json')[0]);
}

// Legacy filenames are local wall-clock labels. Parse in UTC solely for
// ordering and arithmetic, and reject dates that JavaScript would normalize.
export function migrationTimestamp(name: string) {
  const parts = /^(\d{4}-\d{2}-\d{2})-(\d\d)(\d\d)(\d\d)\.json$/.exec(name);
  if (!parts) return undefined;
  const iso = parts[1] + 'T' + parts[2] + ':' + parts[3] + ':' + parts[4] + '.000Z';
  const time = Date.parse(iso);
  return Number.isFinite(time) && new Date(time).toISOString() === iso ? time : undefined;
}

export function migrationFiles(folderPath: string) {
  if (!fs.existsSync(folderPath) || !fs.lstatSync(folderPath).isDirectory()) return [];
  return fs
    .readdirSync(folderPath)
    .filter((file) => file.endsWith('.json'))
    .sort(compareMigrationFiles);
}

export function getNewestMigrationFile(folderPath: string): string | null {
  const newest = migrationFiles(folderPath).at(-1);
  return newest ? path.join(folderPath, newest) : null;
}

export function deploymentRecipeToJson(recipe: DeploymentRecipe): MigrationJson {
  return {
    cell_recipes: recipe.cellRecipes.map((val) => {
      if (BigInt(val.occupiedCapacity) > BigInt(Number.MAX_SAFE_INTEGER)) {
        // CKB blocksize limit is 500k, so it should be impossible to have a cell occupied data larger than Number.MAX_SAFE_INTEGER which is 9007,1992,5474,0991
        logger.error(
          `invalid occupiedCapacity: ${val.occupiedCapacity}, the cell_recipes json might be incorrect for cell outpoint ${val.txHash}:${+val.index}`,
        );
      }
      return {
        name: val.name,
        tx_hash: val.txHash,
        index: +val.index,
        occupied_capacity: +BigInt(val.occupiedCapacity).toString(10),
        min_cell_capacity: val.minCellCapacity != null ? BigInt(val.minCellCapacity).toString(10) : undefined,
        cell_capacity: val.cellCapacity != null ? BigInt(val.cellCapacity).toString(10) : undefined,
        data_hash: val.dataHash,
        type_id: val.typeId,
      };
    }),
    dep_group_recipes: recipe.depGroupRecipes.map((val) => {
      if (BigInt(val.occupiedCapacity) > BigInt(Number.MAX_SAFE_INTEGER)) {
        // CKB blocksize limit is 500k, so it should be impossible to have a cell occupied data larger than Number.MAX_SAFE_INTEGER which is 9007,1992,5474,0991
        logger.error(
          `invalid occupiedCapacity: ${val.occupiedCapacity}, the dep_group_recipes json might be incorrect for cell outpoint ${val.txHash}:${+val.index}`,
        );
      }
      return {
        name: val.name,
        tx_hash: val.txHash,
        index: +val.index,
        data_hash: val.dataHash,
        occupied_capacity: +BigInt(val.occupiedCapacity).toString(10),
      };
    }),
  };
}

export function deploymentRecipeFromJson(json: MigrationJson): DeploymentRecipe {
  const toHexOptional = (v?: string | number) => (v != null ? '0x' + BigInt(v).toString(16) : undefined);
  return {
    cellRecipes: json.cell_recipes.map((val) => {
      return {
        name: val.name,
        txHash: val.tx_hash,
        index: '0x' + val.index.toString(16),
        occupiedCapacity: '0x' + BigInt(val.occupied_capacity).toString(16),
        minCellCapacity: toHexOptional(val.min_cell_capacity),
        cellCapacity: toHexOptional(val.cell_capacity),
        dataHash: val.data_hash,
        typeId: val.type_id,
      };
    }),
    depGroupRecipes: json.dep_group_recipes.map((val) => {
      return {
        name: val.name,
        txHash: val.tx_hash,
        index: '0x' + val.index.toString(16),
        dataHash: val.data_hash,
        occupiedCapacity: '0x' + val.occupied_capacity.toString(16),
      };
    }),
  };
}
