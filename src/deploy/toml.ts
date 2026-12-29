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

export function deploymentArtifactPath(rawInput: string, baseDir: string = process.cwd()) {
  // Join without lexical path.resolve/path.normalize first so `symlink-dir/..` is resolved by the OS.
  const baseDirClean = path.resolve(baseDir);
  const joinedInput = path.isAbsolute(rawInput) ? rawInput : baseDirClean + path.sep + rawInput;
  const physicalBaseDir = tryRealpathNative(baseDir) ?? baseDirClean;
  const physicalArtifact = tryRealpathNative(joinedInput) ?? path.resolve(physicalBaseDir, rawInput);

  // Candidate 1: the NORMALIZED spelling of the project-relative candidate alias, when it passes
  // both identity checks (OS traversal and lexical resolution reach the selected physical file).
  // Using the normalized spelling avoids keeping a redundant `debug/..` segment in the record.
  const foundSuffix = projectRelativeSuffix(joinedInput, physicalBaseDir);
  const rawCandidateRel =
    foundSuffix ??
    (path.isAbsolute(rawInput)
      ? path.relative(physicalBaseDir, physicalArtifact)
      : rawInput.replace(/^(?:\.[/\\])+/, ''));
  const normalizedCandidateRel = path.normalize(rawCandidateRel.replace(/\//g, path.sep));

  const matchesPhysicalArtifact = (relCandidate: string): boolean =>
    isRelativePathString(relCandidate) &&
    tryRealpathNative(physicalBaseDir + path.sep + relCandidate) === physicalArtifact &&
    tryRealpathNative(path.resolve(physicalBaseDir, relCandidate)) === physicalArtifact;

  // Candidate 2: original basename joined onto the physically resolved parent directory relative to
  // the project root (e.g. `shortcut/../counter.bc` where `shortcut` -> `build/sub` yields `build/counter.bc`),
  // preserving checkout-local aliases when `shortcut/..` cannot be collapsed lexically.
  const sepIndex = Math.max(joinedInput.lastIndexOf('/'), joinedInput.lastIndexOf('\\'));
  const rawParent = sepIndex > 0 ? joinedInput.slice(0, sepIndex) : path.parse(joinedInput).root;
  const entryName = sepIndex >= 0 ? joinedInput.slice(sepIndex + 1) : path.basename(joinedInput);
  const resolvedParent = tryRealpathNative(rawParent);
  const parentAliasRel = resolvedParent ? path.join(path.relative(physicalBaseDir, resolvedParent), entryName) : '';

  const physicalFallbackRel = path.relative(physicalBaseDir, physicalArtifact);
  let chosenRel = physicalFallbackRel;
  if (matchesPhysicalArtifact(normalizedCandidateRel)) {
    chosenRel = normalizedCandidateRel;
  } else if (
    parentAliasRel.length > 0 &&
    parentAliasRel !== '..' &&
    !parentAliasRel.startsWith('..' + path.sep) &&
    isRelativePathString(parentAliasRel) &&
    tryRealpathNative(physicalBaseDir + path.sep + parentAliasRel) === physicalArtifact
  ) {
    chosenRel = parentAliasRel;
  }

  return chosenRel && !path.isAbsolute(chosenRel) ? chosenRel.split(path.sep).join('/') : physicalArtifact;
}

export function deploymentToml(options: DeploymentOptions, baseDir: string = process.cwd()) {
  const storedBinFilePath = deploymentArtifactPath(options.binFilePath, baseDir);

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

  return toml.stringify(data as unknown as JsonMap);
}
export function generateDeploymentTomlInPath(
  options: DeploymentOptions,
  outputFilePath: string,
  baseDir: string = process.cwd(),
) {
  const tomlString = deploymentToml(options, baseDir);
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
