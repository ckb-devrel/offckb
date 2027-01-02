import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  MAX_DEPLOY_ARTIFACT_BYTES,
  selectDeployArtifacts,
  isElfFile,
  matchesArtifactPattern,
} from '../src/deploy/artifacts';

function writeElf(filePath: string, extraSizeBytes = 0): void {
  const header = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]);
  const body = Buffer.alloc(Math.max(0, 128 + extraSizeBytes - header.length), 0xab);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.concat([header, body]));
}

describe('selectDeployArtifacts', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb-artifacts-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses the same bytecode extension rule with a broad template filter', () => {
    for (const name of ['.bc', 'widget.BC', 'widget.js', 'widget.bc.map'])
      fs.writeFileSync(path.join(tmpDir, name), 'data');
    const { selected } = selectDeployArtifacts(tmpDir, { only: ['*'], bytecodeOnly: true });
    expect(selected).toEqual([path.join(tmpDir, 'widget.BC')]);
  });

  it('defaults to ELF and .bc files, skipping small and large .debug, .dSYM, .pdb and non-contract files with reasons', () => {
    writeElf(path.join(tmpDir, 'wots-c-lock')); // ~128 B stripped ELF, no extension
    writeElf(path.join(tmpDir, 'small.elf')); // small ELF with extension
    fs.writeFileSync(path.join(tmpDir, 'counter.bc'), Buffer.from('0102030405', 'hex')); // tiny .bc bytecode
    fs.writeFileSync(path.join(tmpDir, 'ascii-only.bc'), '00010203'); // .bc without bytes > 127

    fs.writeFileSync(path.join(tmpDir, 'tiny.debug'), 'debug'); // small .debug under 500 KiB
    writeElf(path.join(tmpDir, 'wots-c-lock.debug'), 600 * 1024); // 21MB-like oversized .debug (also ELF header)
    fs.writeFileSync(path.join(tmpDir, 'symbols.pdb'), Buffer.from([0x89, 0x50, 0x00]));
    fs.mkdirSync(path.join(tmpDir, 'wots-c-lock.dSYM'));
    writeElf(path.join(tmpDir, 'wots-c-lock.dSYM', 'Contents'));
    fs.writeFileSync(path.join(tmpDir, 'README.md'), 'plain text notes');
    fs.writeFileSync(path.join(tmpDir, 'random.bin'), Buffer.from('68656c6c6f', 'hex')); // all ASCII bytes, not ELF/.bc
    fs.mkdirSync(path.join(tmpDir, 'nested-dir'));

    const { selected, skipped } = selectDeployArtifacts(tmpDir);
    expect(selected.map((p) => path.basename(p)).sort()).toEqual([
      'ascii-only.bc',
      'counter.bc',
      'small.elf',
      'wots-c-lock',
    ]);

    const reasonFor = (name: string) => skipped.find((s) => path.basename(s.path) === name)?.reason;
    expect(reasonFor('tiny.debug')).toMatch(/\*\.debug/);
    expect(reasonFor('wots-c-lock.debug')).toMatch(/\*\.debug/); // filtered by kind, before size limit
    expect(reasonFor('symbols.pdb')).toMatch(/\*\.pdb/);
    expect(reasonFor('wots-c-lock.dSYM')).toMatch(/directory/);
    expect(reasonFor('README.md')).toMatch(/not an ELF binary or \.bc/);
    expect(reasonFor('random.bin')).toMatch(/not an ELF binary or \.bc/);
    expect(reasonFor('nested-dir')).toMatch(/directory/);
  });

  it('skips >500 KiB ELF/.bc artifacts with sizeBytes flagged for a prominent warning instead of silently dropping', () => {
    writeElf(path.join(tmpDir, 'huge-contract'), MAX_DEPLOY_ARTIFACT_BYTES + 100);
    writeElf(path.join(tmpDir, 'small-contract'));

    const { selected, skipped } = selectDeployArtifacts(tmpDir);
    expect(selected.map((p) => path.basename(p))).toEqual(['small-contract']);
    expect(skipped).toHaveLength(1);
    expect(skipped[0].path).toBe(path.join(tmpDir, 'huge-contract'));
    expect(skipped[0].reason).toMatch(/exceeds/);
    expect(skipped[0].sizeBytes).toBeGreaterThan(MAX_DEPLOY_ARTIFACT_BYTES);
  });

  it('supports --only globs/exact names overriding default filter and --exclude filtering matches', () => {
    writeElf(path.join(tmpDir, 'alpha'));
    writeElf(path.join(tmpDir, 'beta'));
    fs.writeFileSync(path.join(tmpDir, 'gamma.bc'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(tmpDir, 'notes.txt'), 'plain text');

    // Plain --only matches exact names and overrides default ELF/.bc filter for notes.txt
    const onlyTxt = selectDeployArtifacts(tmpDir, { only: ['notes.txt'] });
    expect(onlyTxt.selected.map((p) => path.basename(p))).toEqual(['notes.txt']);
    expect(onlyTxt.skipped.find((s) => path.basename(s.path) === 'alpha')?.reason).toMatch(/--only/);

    // Glob --only plus comma/repeat syntax
    const onlyGlob = selectDeployArtifacts(tmpDir, { only: ['alp*, gamma.bc'] });
    expect(onlyGlob.selected.map((p) => path.basename(p)).sort()).toEqual(['alpha', 'gamma.bc']);

    // --exclude removes matching files even from --only matches
    const excluded = selectDeployArtifacts(tmpDir, { only: ['alpha', 'beta', 'gamma.bc'], exclude: ['*.bc', 'beta'] });
    expect(excluded.selected.map((p) => path.basename(p))).toEqual(['alpha']);
    expect(excluded.skipped.find((s) => path.basename(s.path) === 'beta')?.reason).toMatch(/--exclude/);
    expect(excluded.skipped.find((s) => path.basename(s.path) === 'gamma.bc')?.reason).toMatch(/--exclude/);

    // --only can explicitly opt in a small .debug file
    fs.writeFileSync(path.join(tmpDir, 'alpha.debug'), 'tiny debug');
    const optInDebug = selectDeployArtifacts(tmpDir, { only: ['alpha.debug'] });
    expect(optInDebug.selected.map((p) => path.basename(p))).toEqual(['alpha.debug']);
  });

  it('does not apply default directory filters to an explicit single file, but honors explicit --only/--exclude', () => {
    const debugFile = path.join(tmpDir, 'my-contract.debug');
    fs.writeFileSync(debugFile, 'not even high bytes'); // non-binary small .debug file

    expect(selectDeployArtifacts(debugFile).selected).toEqual([debugFile]);
    expect(selectDeployArtifacts(debugFile, { exclude: ['*.debug'] }).selected).toEqual([]);
    expect(selectDeployArtifacts(debugFile, { only: ['other-*'] }).selected).toEqual([]);
    expect(selectDeployArtifacts(debugFile, { only: ['my-*'] }).selected).toEqual([debugFile]);

    // Oversized explicit file still hits the 500 KiB guard
    writeElf(path.join(tmpDir, 'huge-explicit'), MAX_DEPLOY_ARTIFACT_BYTES + 1);
    const huge = selectDeployArtifacts(path.join(tmpDir, 'huge-explicit'));
    expect(huge.selected).toEqual([]);
    expect(huge.skipped[0].reason).toMatch(/exceeds/);
  });

  it('rejects explicitly empty or whitespace/comma-only --only instead of falling back to all defaults', () => {
    writeElf(path.join(tmpDir, 'contract'));

    expect(() => selectDeployArtifacts(tmpDir, { only: [''] })).toThrow(/--only/);
    expect(() => selectDeployArtifacts(tmpDir, { only: ['  ', ' , '] })).toThrow(/--only/);
    expect(() => selectDeployArtifacts(tmpDir, { only: [] })).toThrow(/--only/);

    // Omitted --only (or undefined) still applies normal default selection
    expect(selectDeployArtifacts(tmpDir, { only: undefined }).selected).toEqual([path.join(tmpDir, 'contract')]);
  });

  it('applies --only/--exclude before opening entries and skips unreadable candidates without aborting', () => {
    const goodBc = path.join(tmpDir, 'good.bc');
    fs.writeFileSync(goodBc, Buffer.from([1, 2, 3]));
    const excludedUnreadable = path.join(tmpDir, 'excluded-secret.bin');
    fs.writeFileSync(excludedUnreadable, Buffer.from('0x7fELF', 'hex'));
    const defaultScanUnreadable = path.join(tmpDir, 'unknown-unreadable.bin');
    fs.writeFileSync(defaultScanUnreadable, Buffer.from([0x99, 0x88]));

    // Mock EACCES on openSync (chmod 000 is not enforced on Windows CI)
    const realOpenSync = fs.openSync.bind(fs);
    const openSpy = jest.spyOn(fs, 'openSync').mockImplementation(((filePath: fs.PathLike, ...rest: unknown[]) => {
      if (filePath === excludedUnreadable || filePath === defaultScanUnreadable) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return (realOpenSync as (...args: unknown[]) => number)(filePath, ...rest);
    }) as typeof fs.openSync);

    try {
      // Excluded by --only/--exclude: openSync must NEVER be called for them
      const onlyResult = selectDeployArtifacts(tmpDir, { only: ['good.bc'] });
      expect(onlyResult.selected).toEqual([goodBc]);
      expect(onlyResult.skipped.find((s) => s.path === excludedUnreadable)?.reason).toMatch(/--only/);
      expect(onlyResult.skipped.find((s) => s.path === defaultScanUnreadable)?.reason).toMatch(/--only/);

      const excludeResult = selectDeployArtifacts(tmpDir, { exclude: ['*.bin'] });
      expect(excludeResult.selected).toEqual([goodBc]);
      expect(excludeResult.skipped.find((s) => s.path === excludedUnreadable)?.reason).toMatch(/--exclude/);
      expect(openSpy).not.toHaveBeenCalledWith(excludedUnreadable, expect.anything());
      expect(openSpy).not.toHaveBeenCalledWith(defaultScanUnreadable, expect.anything());

      // Default scan: unreadable non-.bc file fails ELF open gracefully with a skip reason, batch continues
      openSpy.mockClear();
      const defaultResult = selectDeployArtifacts(tmpDir);
      expect(defaultResult.selected).toEqual([goodBc]);
      expect(defaultResult.skipped.find((s) => s.path === defaultScanUnreadable)?.reason).toMatch(/unreadable/);
      expect(openSpy).toHaveBeenCalledWith(defaultScanUnreadable, 'r');
    } finally {
      openSpy.mockRestore();
    }
  });

  it('treats unmatched [ literally in both comma splitting and glob matching for --only and --exclude', () => {
    // Otherwise-selected .bc fixtures with unmatched '[' BEFORE the comma in the pattern
    fs.writeFileSync(path.join(tmpDir, 'weird-[a.bc'), Buffer.from([1, 2, 3]));
    fs.writeFileSync(path.join(tmpDir, 'other.bc'), Buffer.from([4]));
    fs.writeFileSync(path.join(tmpDir, 'third.bc'), Buffer.from([5]));

    // Control: default scan selects all .bc files including the bracket-named one
    expect(selectDeployArtifacts(tmpDir).selected.map((p) => path.basename(p))).toEqual([
      'other.bc',
      'third.bc',
      'weird-[a.bc',
    ]);

    // Exclude parity: comma-list with unmatched bracket before comma vs repeated flags
    const excludeList = selectDeployArtifacts(tmpDir, { exclude: ['weird-[a.bc, other.bc'] });
    const excludeRepeated = selectDeployArtifacts(tmpDir, { exclude: ['weird-[a.bc', 'other.bc'] });
    expect(excludeList.selected.map((p) => path.basename(p))).toEqual(['third.bc']);
    expect(excludeList.selected).toEqual(excludeRepeated.selected);

    // Include parity with unmatched bracket before comma
    const includeList = selectDeployArtifacts(tmpDir, { only: ['weird-[a.bc, other.bc'] });
    const includeRepeated = selectDeployArtifacts(tmpDir, { only: ['weird-[a.bc', 'other.bc'] });
    expect(includeList.selected.map((p) => path.basename(p)).sort()).toEqual(['other.bc', 'weird-[a.bc']);
    expect(includeList.selected).toEqual(includeRepeated.selected);
  });

  it('keeps commas inside bracket glob classes while splitting commas outside brackets', () => {
    fs.writeFileSync(path.join(tmpDir, 'contract-a.txt'), 'a');
    fs.writeFileSync(path.join(tmpDir, 'contract-b.txt'), 'b');
    fs.writeFileSync(path.join(tmpDir, 'contract-c.txt'), 'c');
    fs.writeFileSync(path.join(tmpDir, 'plain.txt'), 'p');

    const bracketOnly = selectDeployArtifacts(tmpDir, { only: ['contract-[a,b].txt'] });
    expect(bracketOnly.selected.map((p) => path.basename(p))).toEqual(['contract-a.txt', 'contract-b.txt']);

    const mixed = selectDeployArtifacts(tmpDir, { only: ['contract-[a,b].txt, plain.txt'] });
    expect(mixed.selected.map((p) => path.basename(p))).toEqual(['contract-a.txt', 'contract-b.txt', 'plain.txt']);
  });

  it('preflights readability of all selected artifacts before returning any selection', () => {
    fs.writeFileSync(path.join(tmpDir, 'a.bc'), Buffer.from([1]));
    fs.writeFileSync(path.join(tmpDir, 'b.bc'), Buffer.from([2]));

    const realReadFileSync = fs.readFileSync.bind(fs);
    const readSpy = jest.spyOn(fs, 'readFileSync').mockImplementation(((
      file: fs.PathOrFileDescriptor,
      ...rest: unknown[]
    ) => {
      if (file === path.join(tmpDir, 'b.bc')) {
        throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      }
      return (realReadFileSync as (...args: unknown[]) => unknown)(file, ...rest);
    }) as typeof fs.readFileSync);

    try {
      expect(() => selectDeployArtifacts(tmpDir)).toThrow(/Preflight readability/);
      // Preflight read `a.bc` first, then failed on `b.bc` before deploy could start
      const readPaths = readSpy.mock.calls.map((c) => c[0]);
      expect(readPaths).toContain(path.join(tmpDir, 'a.bc'));
      expect(readPaths).toContain(path.join(tmpDir, 'b.bc'));
    } finally {
      readSpy.mockRestore();
    }
  });

  it('preserves filesystem identity for relative single-file and absolute directory targets with symlink/..', () => {
    if (process.platform === 'win32') return;
    // symlink `link` -> realA/sub, so `link/../...` resolves physically to realA/..., not lexical parent.
    fs.mkdirSync(path.join(tmpDir, 'realA', 'sub'), { recursive: true });
    fs.symlinkSync(path.join(tmpDir, 'realA', 'sub'), path.join(tmpDir, 'link'), 'dir');

    const rightSingle = path.join(tmpDir, 'realA', 'single.bc');
    const wrongSingle = path.join(tmpDir, 'single.bc');
    fs.writeFileSync(rightSingle, Buffer.from([0xaa]));
    fs.writeFileSync(wrongSingle, Buffer.from([0xbb]));

    const relTricky = 'link' + path.sep + '..' + path.sep + 'single.bc';
    const joinedSingle = tmpDir + path.sep + relTricky; // what deploy() now builds without path.resolve
    const singleResult = selectDeployArtifacts(joinedSingle);
    expect(singleResult.selected).toHaveLength(1);
    expect(Array.from(fs.readFileSync(singleResult.selected[0]))).toEqual([0xaa]);

    // Absolute directory path containing symlink + `..`: OS resolves to realA/dir, lexical to tmpDir/dir
    fs.mkdirSync(path.join(tmpDir, 'realA', 'dir'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'dir'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'realA', 'dir', 'contract.bc'), Buffer.from([0xcc]));
    fs.writeFileSync(path.join(tmpDir, 'dir', 'contract.bc'), Buffer.from([0xdd]));

    const trickyDir = tmpDir + path.sep + 'link' + path.sep + '..' + path.sep + 'dir';
    const dirResult = selectDeployArtifacts(trickyDir);
    expect(dirResult.selected).toHaveLength(1);
    expect(Array.from(fs.readFileSync(dirResult.selected[0]))).toEqual([0xcc]);
  });

  it('handles broken symlinks gracefully with a skip reason instead of aborting the batch', () => {
    if (process.platform === 'win32') return; // symlink creation may require privileges on Windows
    writeElf(path.join(tmpDir, 'good-contract'));
    fs.symlinkSync(path.join(tmpDir, 'does-not-exist'), path.join(tmpDir, 'broken-link'));
    fs.symlinkSync(path.join(tmpDir, 'good-contract'), path.join(tmpDir, 'linked-contract'));

    const { selected, skipped } = selectDeployArtifacts(tmpDir);
    expect(selected.sort()).toEqual([path.join(tmpDir, 'good-contract'), path.join(tmpDir, 'linked-contract')].sort());
    expect(skipped).toHaveLength(1);
    expect(skipped[0].reason).toMatch(/broken symlink/);
  });

  it('supports ** and ? globs and relative paths in matchesArtifactPattern, and isElfFile checks magic bytes', () => {
    // matchesArtifactPattern matches path strings directly, while selectDeployArtifacts only scans top-level entries.
    const nested = path.join(tmpDir, 'sub dir');
    fs.mkdirSync(nested);
    const elfPath = path.join(nested, 'my-contract');
    writeElf(elfPath);
    const bcPath = path.join(nested, 'script.bc');
    fs.writeFileSync(bcPath, 'abc'); // pure ASCII bytes

    expect(isElfFile(elfPath)).toBe(true);
    expect(isElfFile(bcPath)).toBe(false);
    expect(matchesArtifactPattern('sub dir/*.bc', bcPath, tmpDir)).toBe(true);
    expect(matchesArtifactPattern('**/*.bc', bcPath, tmpDir)).toBe(true);
    expect(matchesArtifactPattern('my-contrac?', elfPath, tmpDir)).toBe(true);
    expect(matchesArtifactPattern('my-contrac', elfPath, tmpDir)).toBe(false);

    const topBc = path.join(tmpDir, 'top.bc');
    fs.writeFileSync(topBc, 'def');
    const { selected } = selectDeployArtifacts(tmpDir, { only: ['**/*.bc'] });
    expect(selected).toEqual([topBc]);
  });
});
