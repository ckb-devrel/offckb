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

function isRelativePathString(p: string): boolean {
  return p.length > 0 && !path.isAbsolute(p) && !isForeignAbsolutePath(p);
}

/** Finds the suffix after the longest path prefix that physically resolves to `physicalBaseDir`. */
function projectRelativeSuffix(joinedInput: string, physicalBaseDir: string): string | null {
  let end = joinedInput.length;
  while (end > 0) {
    const slashIdx = Math.max(joinedInput.lastIndexOf('/', end - 1), joinedInput.lastIndexOf('\\', end - 1));
    if (slashIdx <= 0) break;
    const prefix = joinedInput.slice(0, slashIdx);
    if (tryRealpathNative(prefix) === physicalBaseDir) {
      return joinedInput.slice(slashIdx + 1);
    }
    end = slashIdx;
  }
  return null;
}

export function generateDeploymentTomlInPath(
  options: DeploymentOptions,
  outputFilePath: string,
  baseDir: string = process.cwd(),
) {
  const rawInput = options.binFilePath;
  // Join without lexical path.resolve/path.normalize first so `symlink-dir/..` is resolved by the OS.
  const baseDirClean = path.resolve(baseDir);
  const joinedInput = path.isAbsolute(rawInput) ? rawInput : baseDirClean + path.sep + rawInput;
  const physicalBaseDir = tryRealpathNative(baseDir) ?? baseDirClean;
  const physicalArtifact = tryRealpathNative(joinedInput) ?? path.resolve(physicalBaseDir, rawInput);

  // Prefer a project-relative alias (file OR directory alias like build/current/counter.bc) whenever
  // BOTH its OS traversal and its lexical resolution reach the exact same selected physical file.
  // When lexical resolution changes identity (e.g. `symlink/..`), fall back to physical relative path.
  const foundSuffix = projectRelativeSuffix(joinedInput, physicalBaseDir);
  const rawCandidateRel =
    foundSuffix ??
    (path.isAbsolute(rawInput)
      ? path.relative(physicalBaseDir, physicalArtifact)
      : rawInput.replace(/^(?:\.[/\\])+/, ''));
  const candidateAliasRel = rawCandidateRel.replace(/\//g, path.sep);

  const physicalFallbackRel = path.relative(physicalBaseDir, physicalArtifact);
  let chosenRel = physicalFallbackRel;
  if (
    isRelativePathString(candidateAliasRel) &&
    tryRealpathNative(physicalBaseDir + path.sep + candidateAliasRel) === physicalArtifact &&
    tryRealpathNative(path.resolve(physicalBaseDir, candidateAliasRel)) === physicalArtifact
  ) {
    chosenRel = candidateAliasRel;
  }

  const storedBinFilePath =
    chosenRel && !path.isAbsolute(chosenRel) ? chosenRel.split(path.sep).join('/') : physicalArtifact;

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
 * relative `file` paths are anchored to the physical project root (`realpathSync.native(baseDir)`) and
 * concatenated without lexical `..` collapse so OS traversal resolves `symlink/..` identically to writes.
 */
export function readDeploymentTomlInPath(filePath: string, baseDir: string = process.cwd()) {
  const file = fs.readFileSync(filePath, 'utf-8');
  const data = toml.parse(file) as unknown as DeploymentToml;
  const rawFile = data.cells[0].location.file as string;
  const physicalBaseDir = tryRealpathNative(baseDir) ?? path.resolve(baseDir);
  const resolvedFile =
    isForeignAbsolutePath(rawFile) || path.isAbsolute(rawFile)
      ? rawFile
      : physicalBaseDir + path.sep + rawFile.split('/').join(path.sep);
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
