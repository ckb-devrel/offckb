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

function tryRealpath(targetPath: string): string | null {
  try {
    // Use native realpath(3) so components like `symlink/..` are resolved physically by the OS,
    // unlike non-native fs.realpathSync which collapses `..` lexically in JS first.
    return fs.realpathSync.native(targetPath);
  } catch {
    return null;
  }
}

function isNonEscapingRelative(relPath: string): boolean {
  return relPath.length > 0 && relPath !== '..' && !relPath.startsWith('..' + path.sep) && !path.isAbsolute(relPath);
}

export function generateDeploymentTomlInPath(
  options: DeploymentOptions,
  outputFilePath: string,
  baseDir: string = process.cwd(),
) {
  const rawInput = options.binFilePath;
  // Join without lexical path.resolve/path.normalize first so `symlink-dir/..` is resolved by the OS
  // against the symlink target (preserving actual file identity) before any component collapsing.
  const joinedInput = path.isAbsolute(rawInput) ? rawInput : path.resolve(baseDir) + path.sep + rawInput;
  const physicalArtifact = tryRealpath(joinedInput) ?? path.resolve(baseDir, rawInput);
  const physicalBaseDir = tryRealpath(baseDir) ?? path.resolve(baseDir);

  // Candidate 1: a portable project-relative alias (e.g. build/current -> release/binary, or an
  // in-project symlink pointing to a cache dir) is preferred when it resolves to the exact same file.
  const lexicalCandidateRel = path.isAbsolute(rawInput) ? path.relative(baseDir, rawInput) : path.normalize(rawInput);
  const candidateFullPath = path.resolve(baseDir, lexicalCandidateRel);
  const candidatePhysical = tryRealpath(candidateFullPath);

  let storedBinFilePath: string;
  if (isNonEscapingRelative(lexicalCandidateRel) && candidatePhysical === physicalArtifact) {
    storedBinFilePath = lexicalCandidateRel.split(path.sep).join('/');
  } else {
    // Candidate 2: physical in-project relative path (handles project root accessed via a symlink alias).
    const physicalRel = path.relative(physicalBaseDir, physicalArtifact);
    if (isNonEscapingRelative(physicalRel)) {
      storedBinFilePath = physicalRel.split(path.sep).join('/');
    } else {
      // Outside-project inputs: fall back to lexical relative path or absolute path as before.
      const fallbackRel = path.relative(baseDir, physicalArtifact);
      storedBinFilePath =
        fallbackRel && !path.isAbsolute(fallbackRel) ? fallbackRel.split(path.sep).join('/') : physicalArtifact;
    }
  }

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
 * Reads deployment.toml. Legacy absolute `file` paths are preserved (foreign Windows absolute
 * spellings verbatim, local absolute paths normalized); relative `file` paths are resolved
 * against `baseDir` (the project root, default cwd).
 */
export function readDeploymentTomlInPath(filePath: string, baseDir: string = process.cwd()) {
  const file = fs.readFileSync(filePath, 'utf-8');
  const data = toml.parse(file) as unknown as DeploymentToml;
  const rawFile = data.cells[0].location.file as string;
  const resolvedFile = isForeignAbsolutePath(rawFile)
    ? rawFile
    : path.isAbsolute(rawFile)
      ? path.normalize(rawFile)
      : path.resolve(baseDir, rawFile);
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
