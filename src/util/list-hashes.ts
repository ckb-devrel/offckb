import { execFileSync } from 'child_process';
import { getCKBBinaryPath, readSettings } from '../cfg/setting';
import { H256 } from '../type/base';
import { logger } from './logger';

export interface SystemCell {
  path: string;
  tx_hash: H256;
  index: number;
  data_hash: H256;
  type_hash?: H256;
}

export interface DepGroupCell {
  included_cells: string[];
  tx_hash: H256;
  index: number;
}

export interface SpecHashes {
  spec_hash: H256;
  genesis: H256;
  cellbase: H256;
  system_cells: SystemCell[];
  dep_groups: DepGroupCell[];
}

export interface ListHashes {
  offckb: SpecHashes;
}

export function getDevnetListHashes(version?: string, binaryPath?: string, timeout?: number): string | null {
  const settings = readSettings();
  const ckbVersion = version || settings.bins.defaultCKBVersion;
  const ckbBinPath = binaryPath || getCKBBinaryPath(ckbVersion);
  try {
    return execFileSync(ckbBinPath, ['list-hashes', '-C', settings.devnet.configPath], {
      encoding: 'utf-8',
      ...(timeout ? { timeout } : {}),
    });
  } catch (error) {
    logger.error('Could not run ckb list-hashes: ' + (error as Error).message);
    return null;
  }
}
