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

export function tryRealpathNative(targetPath: string): string | null {
  try {
    // Native realpath(3) resolves `symlink/..` physically by the OS (non-native realpathSync
    // and path.resolve collapse `..` lexically in JS before touching the filesystem).
    return fs.realpathSync.native(targetPath);
  } catch {
    return null;
  }
}

export function generateDeploymentTomlInPath(
  options: DeploymentOptions,
  outputFilePath: string,
  baseDir: string = process.cwd(),
) {
  const rawInput = options.binFilePath;
  // Join without lexical path.resolve/path.normalize first so `symlink-dir/..` is resolved by the OS.
  const joinedInput = path.isAbsolute(rawInput) ? rawInput : path.resolve(baseDir) + path.sep + rawInput;
  const fallbackAbs = path.resolve(baseDir, rawInput);
  const physicalArtifact = tryRealpathNative(joinedInput) ?? fallbackAbs;
  const physicalBaseDir = tryRealpathNative(baseDir) ?? path.resolve(baseDir);

  // Normalize the parent directory physically while preserving the entry's own basename.
  // Keeps portable in-project artifact symlinks (e.g. build/current -> external cache) as
  // stable relative aliases, collapses project-root symlink aliases, and handles `symlink/..`.
  const sepIndex = Math.max(joinedInput.lastIndexOf('/'), joinedInput.lastIndexOf('\\'));
  const rawParent = sepIndex > 0 ? joinedInput.slice(0, sepIndex) : path.parse(joinedInput).root;
  const entryName = joinedInput.slice(sepIndex + 1) || path.basename(joinedInput);
  const physicalParent = tryRealpathNative(rawParent) ?? path.dirname(fallbackAbs);
  const candidateIdentityPath = path.join(physicalParent, entryName);
  const identityPath =
    tryRealpathNative(candidateIdentityPath) === physicalArtifact ? candidateIdentityPath : physicalArtifact;

  // Compute relative paths in one consistent coordinate system (physical project root + physical target).
  const relToPhysicalProject = path.relative(physicalBaseDir, identityPath);
  const storedBinFilePath =
    relToPhysicalProject && !path.isAbsolute(relToPhysicalProject)
      ? relToPhysicalProject.split(path.sep).join('/')
      : physicalArtifact;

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

function isForeignAbsolutePath(filePath: string): boolean {
  // Windows drive-qualified (C:\... or C:/...) and UNC (\\server\share) absolute paths
  return /^[A-Za-z]:[\\/]/.test(filePath) || /^\\\\/.test(filePath);
}

/**
 * Reads deployment.toml. Absolute `file` paths (local or foreign Windows) are returned with their
 * exact stored spelling unchanged (preserving symlink/.. identity and README compatibility);
 * relative `file` paths are resolved against `baseDir` (the project root, default cwd).
 */
export function readDeploymentTomlInPath(filePath: string, baseDir: string = process.cwd()) {
  const file = fs.readFileSync(filePath, 'utf-8');
  const data = toml.parse(file) as unknown as DeploymentToml;
  const rawFile = data.cells[0].location.file as string;
  const resolvedFile =
    isForeignAbsolutePath(rawFile) || path.isAbsolute(rawFile) ? rawFile : path.resolve(baseDir, rawFile);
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
