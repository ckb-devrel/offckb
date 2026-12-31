import fs from 'fs';
import path from 'path';

/** CKB script binaries above 500 KiB are rejected by default to avoid oversized deployments. */
export const MAX_DEPLOY_ARTIFACT_BYTES = 500 * 1024;

export interface SkippedArtifact {
  path: string;
  reason: string;
  sizeBytes?: number;
}

export interface ArtifactSelection {
  selected: string[];
  skipped: SkippedArtifact[];
}

export interface SelectDeployArtifactsOptions {
  /** Patterns replacing the default ELF/.bc include filter (still subject to --exclude and size limit). */
  only?: string[];
  bytecodeOnly?: boolean;
  /** Patterns excluded on top of --only or the default include filter. */
  exclude?: string[];
  maxSizeBytes?: number;
}

export function isElfFile(filePath: string): boolean {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.alloc(4);
    const bytesRead = fs.readSync(fd, buffer, 0, 4, 0);
    return bytesRead === 4 && buffer[0] === 0x7f && buffer[1] === 0x45 && buffer[2] === 0x4c && buffer[3] === 0x46;
  } finally {
    fs.closeSync(fd);
  }
}

export function isBytecodeFile(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === '.bc';
}

/**
 * Default reason a directory entry is not a deployable contract artifact, or null
 * when the entry is a supported ELF binary or .bc bytecode file.
 */
export function defaultArtifactSkipReason(entryPath: string): string | null {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(entryPath);
  } catch {
    return 'broken symlink or unreadable entry';
  }
  if (!stats.isFile()) {
    return stats.isDirectory()
      ? 'directory (e.g. *.dSYM bundle or subfolder); only top-level files are scanned'
      : 'not a regular file (e.g. FIFO or socket)';
  }
  const lowerName = path.basename(entryPath).toLowerCase();
  if (lowerName.endsWith('.debug')) return 'debug symbol file (*.debug)';
  if (lowerName.endsWith('.dsym')) return 'debug symbol bundle (*.dSYM)';
  if (lowerName.endsWith('.pdb')) return 'debug symbol file (*.pdb)';
  if (isBytecodeFile(entryPath)) return null;
  try {
    return isElfFile(entryPath) ? null : 'not an ELF binary or .bc bytecode file';
  } catch {
    return 'unreadable file (could not open for inspection)';
  }
}

function splitPatternList(input: string): string[] {
  // Split on commas outside complete bracket glob classes; mirror globToRegExp, where an
  // unmatched `[` (no closing `]` ahead) is treated as a literal character rather than a class.
  const parts: string[] = [];
  let current = '';
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '[') {
      const closeIdx = input.indexOf(']', i + 1);
      if (closeIdx !== -1) {
        current += input.slice(i, closeIdx + 1);
        i = closeIdx;
        continue;
      }
    }
    if (ch === ',') {
      parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  parts.push(current);
  return parts;
}

function normalizePatterns(patterns?: string[]): string[] {
  if (!patterns || patterns.length === 0) return [];
  return patterns
    .flatMap(splitPatternList)
    .map((p) => p.trim().replace(/\\/g, '/'))
    .filter((p) => p.length > 0);
}

function globToRegExp(pattern: string): RegExp {
  let regex = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // `**/` matches zero or more directories; trailing `**` matches anything.
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i + 1);
      if (end !== -1) {
        const cls = pattern.slice(i + 1, end);
        regex += cls.startsWith('!')
          ? '[^' + escapeRegExpClass(cls.slice(1)) + ']'
          : '[' + escapeRegExpClass(cls) + ']';
        i = end;
      } else {
        regex += '\\[';
      }
    } else {
      regex += ch.replace(/[.+^${}()|\\]/g, '\\$&');
    }
  }
  regex += '$';
  return new RegExp(regex);
}

function escapeRegExpClass(cls: string): string {
  return cls.replace(/\\/g, '\\\\');
}

export function matchesArtifactPattern(pattern: string, filePath: string, baseDir: string): boolean {
  const relPath = path.relative(baseDir, filePath).split(path.sep).join('/');
  const baseName = path.basename(filePath);
  const matcher = globToRegExp(pattern);
  return matcher.test(relPath) || matcher.test(baseName);
}

function matchesAnyPattern(filePath: string, baseDir: string, patterns: string[]): boolean {
  return patterns.some((pattern) => matchesArtifactPattern(pattern, filePath, baseDir));
}

/**
 * Selects contract artifacts for deployment.
 *
 * - Explicit single file: bypasses default ELF/.bc and debug-file filters (still honors
 *   explicit --only/--exclude patterns and the max size limit).
 * - Directory scan: includes ELF binaries and .bc bytecode by default and skips *.debug,
 *   *.dSYM, *.pdb and non-contract files with explicit reasons. `--only` overrides the
 *   default include filter; `--exclude` always filters matches out.
 * - Artifacts larger than maxSizeBytes (default 500 KiB) are skipped with `sizeBytes` set
 *   so callers can emit a prominent warning.
 */
export function selectDeployArtifacts(
  targetPath: string,
  options: SelectDeployArtifactsOptions = {},
): ArtifactSelection {
  if (!fs.existsSync(targetPath)) {
    throw new Error(`File or Folder does not exist: ${targetPath}`);
  }
  const maxSizeBytes = options.maxSizeBytes ?? MAX_DEPLOY_ARTIFACT_BYTES;
  // Distinguish an omitted --only from an explicitly supplied but empty/whitespace-only --only:
  // the latter must fail closed rather than falling back to selecting all default artifacts.
  const onlyProvided = options.only != null;
  const onlyPatterns = normalizePatterns(options.only);
  const excludePatterns = normalizePatterns(options.exclude);
  if (onlyProvided && onlyPatterns.length === 0) {
    throw new Error('--only was provided but contained no non-empty file patterns.');
  }

  const targetStat = fs.statSync(targetPath);
  const isDirScan = targetStat.isDirectory();
  const baseDir = isDirScan ? targetPath : path.dirname(targetPath);
  // Concatenate without path.join/path.resolve so `symlink/..` in targetPath is resolved by the OS,
  // not collapsed lexically before opening/reading entries.
  const candidates = isDirScan
    ? fs
        .readdirSync(targetPath)
        .sort()
        .map((name) => targetPath + path.sep + name)
    : [targetPath];

  const selected: string[] = [];
  const skipped: SkippedArtifact[] = [];

  for (const candidate of candidates) {
    let stats: fs.Stats;
    try {
      stats = fs.statSync(candidate);
    } catch {
      skipped.push({ path: candidate, reason: 'broken symlink or unreadable entry' });
      continue;
    }
    const sizeBytes = stats.size;

    // Reject non-regular entries without opening them for type detection.
    if (!stats.isFile()) {
      skipped.push({
        path: candidate,
        reason: stats.isDirectory()
          ? 'directory (e.g. *.dSYM bundle or subfolder); only top-level files are scanned'
          : 'not a regular file (e.g. FIFO or socket)',
      });
      continue;
    }

    if (options.bytecodeOnly && !candidate.endsWith('.bc')) {
      skipped.push({ path: candidate, reason: 'not a .bc file', sizeBytes });
      continue;
    }

    // Apply explicit --only/--exclude patterns BEFORE opening files for default type detection,
    // so excluded/non-matching unreadable files cannot abort selection.
    if (onlyProvided && !matchesAnyPattern(candidate, baseDir, onlyPatterns)) {
      skipped.push({ path: candidate, reason: 'does not match --only patterns', sizeBytes });
      continue;
    }
    if (excludePatterns.length > 0 && matchesAnyPattern(candidate, baseDir, excludePatterns)) {
      skipped.push({ path: candidate, reason: 'matched by --exclude pattern', sizeBytes });
      continue;
    }

    // Default type check (ELF/.bc and debug suffix rules) only runs on surviving directory entries.
    // --only explicitly overrides default type/debug filtering; single-file targets bypass it too.
    if (isDirScan && !onlyProvided) {
      const defaultReason = defaultArtifactSkipReason(candidate);
      if (defaultReason != null) {
        skipped.push({ path: candidate, reason: defaultReason, sizeBytes });
        continue;
      }
    }
    if (sizeBytes > maxSizeBytes) {
      skipped.push({
        path: candidate,
        reason: `size ${sizeBytes} bytes exceeds the ${maxSizeBytes} bytes (500 KiB) maximum deployable binary size`,
        sizeBytes,
      });
      continue;
    }
    selected.push(candidate);
  }

  return { selected: preflightReadableArtifacts(selected), skipped };
}

/**
 * Verifies every selected artifact can be fully read BEFORE any deployment starts,
 * so a late unreadable file cannot leave earlier deployed contracts without records.
 * Excluded/skipped entries are never opened here.
 */
function preflightReadableArtifacts(selected: string[]): string[] {
  for (const filePath of selected) {
    try {
      fs.readFileSync(filePath);
    } catch (error) {
      throw new Error(
        `Preflight readability check failed for selected artifact ${filePath}: ${(error as Error).message}`,
      );
    }
  }
  return selected;
}
