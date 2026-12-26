import fs from 'fs';
import toml, { JsonMap } from '@iarna/toml';
import path, { dirname } from 'path';
import { HashType } from '@ckb-ccc/core';
import { HexString } from '../type/base';
import { logger } from '../util/logger';

export interface DeploymentOptions {
  name: string;
  binFilePath: string;
  enableTypeId: boolean;
  lockScript: {
    codeHash: HexString;
    hashType: HashType;
    args: HexString;
  };
}

export interface DeploymentToml {
  cells: {
    name: string;
    enable_type_id: boolean;
    location: {
      file: string;
    };
  }[];
  lock: {
    code_hash: string;
    args: string;
    hash_type: HashType;
  };
}

function tryRealpath(targetPath: string): string {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export function generateDeploymentTomlInPath(
  options: DeploymentOptions,
  outputFilePath: string,
  baseDir: string = process.cwd(),
) {
  const absBinFilePath = path.isAbsolute(options.binFilePath)
    ? path.normalize(options.binFilePath)
    : path.resolve(baseDir, options.binFilePath);

  // Resolve physical paths first so passing an absolute target through a symlink alias
  // (while cwd is the physical project path, or vice versa) still yields a clean in-project relative path.
  const realBaseDir = tryRealpath(baseDir);
  const realBinFilePath = tryRealpath(absBinFilePath);
  const relativeRealPath = path.relative(realBaseDir, realBinFilePath);
  const isInsidePhysicalProject =
    relativeRealPath.length > 0 && !relativeRealPath.startsWith('..') && !path.isAbsolute(relativeRealPath);

  const relativeBinFilePath = isInsidePhysicalProject ? relativeRealPath : path.relative(baseDir, absBinFilePath);
  // Store project-root-relative paths (with forward slashes) so deployment.toml
  // never leaks machine-specific absolute paths like /Users/<name>/...
  const storedBinFilePath =
    relativeBinFilePath && !path.isAbsolute(relativeBinFilePath)
      ? relativeBinFilePath.split(path.sep).join('/')
      : absBinFilePath;

  const data: DeploymentToml = {
    cells: [
      {
        name: options.name,
        enable_type_id: options.enableTypeId,
        location: {
          file: storedBinFilePath,
        },
      },
    ],
    lock: {
      code_hash: options.lockScript.codeHash,
      args: options.lockScript.args,
      hash_type: options.lockScript.hashType,
    },
  };

  const tomlString = toml.stringify(data as unknown as JsonMap);
  if (outputFilePath) {
    if (!fs.existsSync(dirname(outputFilePath))) {
      fs.mkdirSync(dirname(outputFilePath), { recursive: true });
    }
    fs.writeFileSync(outputFilePath, tomlString);
    logger.info(`- ${options.name} deployment.toml file ${outputFilePath} generated successfully.`);
  }
}

/**
 * Reads deployment.toml. Legacy absolute `file` paths are returned as-is (normalized);
 * relative `file` paths are resolved against `baseDir` (the project root, default cwd).
 */
export function readDeploymentTomlInPath(filePath: string, baseDir: string = process.cwd()) {
  const file = fs.readFileSync(filePath, 'utf-8');
  const data = toml.parse(file) as unknown as DeploymentToml;
  const rawFile = data.cells[0].location.file as string;
  const resolvedFile = path.isAbsolute(rawFile) ? path.normalize(rawFile) : path.resolve(baseDir, rawFile);
  return {
    cells: [
      {
        name: data.cells[0].name as string,
        enableTypeId: data.cells[0].enable_type_id,
        location: {
          file: resolvedFile,
        },
      },
    ],
    lock: {
      codeHash: data.lock.code_hash as string,
      args: data.lock.args as string,
      hashType: data.lock.hash_type as string,
    },
  };
}
