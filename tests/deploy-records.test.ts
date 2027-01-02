import fs from 'fs';
import os from 'os';
import path from 'path';
import toml from '@iarna/toml';
import { ccc } from '@ckb-ccc/core';
import {
  generateDeploymentTomlInPath,
  readDeploymentTomlInPath,
  tryRealpathNative,
  DeploymentOptions,
} from '../src/deploy/toml';
import { generateScriptInfoJsonFile } from '../src/deploy/script';
import {
  deploymentRecipeToJson,
  deploymentRecipeFromJson,
  readDeploymentMigrationFile,
  generateDeploymentMigrationFileInPath,
} from '../src/deploy/migration';
import { computeDataOccupiedCapacityShannons, computeMinCellCapacityShannons } from '../src/deploy/capacity';
import { TYPE_ID_SCRIPT as SYSTEM_TYPE_ID } from '../src/scripts/const';
import * as devnetScripts from '../src/scripts/private';
import { CKB } from '../src/sdk/ckb';
import * as fork from '../src/devnet/fork';
import { deployBinary, deployBinaries } from '../src/deploy';
import { getScriptInfoFrom } from '../src/scripts/util';
import { Network } from '../src/type/base';
import { logger } from '../src/util/logger';

jest.mock('../src/util/logger', () => ({
  logger: { info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() },
}));

const LOCK_SCRIPT = {
  codeHash: ('0x' + '11'.repeat(32)) as `0x${string}`,
  hashType: 'type' as const,
  args: ('0x' + '22'.repeat(20)) as `0x${string}`,
};

const TYPE_ID_SCRIPT = {
  codeHash: ('0x' + '33'.repeat(32)) as `0x${string}`,
  hashType: 'type' as const,
  args: ('0x' + '44'.repeat(32)) as `0x${string}`,
};

describe('deployment.toml relative paths', () => {
  let projectRoot: string;

  beforeEach(() => {
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb project root '));
  });

  afterEach(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
  });

  it('writes paths relative to project root without machine absolute path and resolves them on read (with spaces)', () => {
    const binFilePath = path.join(projectRoot, 'build', 'release dir', 'my contract.bc');
    fs.mkdirSync(path.dirname(binFilePath), { recursive: true });
    fs.writeFileSync(binFilePath, Buffer.from([1, 2, 3]));
    const tomlPath = path.join(projectRoot, 'deployment', 'devnet', 'my contract.bc', 'deployment.toml');

    const options: DeploymentOptions = {
      name: 'my contract.bc',
      binFilePath,
      enableTypeId: true,
      lockScript: LOCK_SCRIPT,
    };
    generateDeploymentTomlInPath(options, tomlPath, projectRoot);

    const rawToml = fs.readFileSync(tomlPath, 'utf8');
    expect(rawToml).not.toContain(projectRoot);
    expect(rawToml).not.toContain('/Users/');
    const parsed = toml.parse(rawToml) as unknown as { cells: { location: { file: string } }[] };
    expect(parsed.cells[0].location.file).toBe('build/release dir/my contract.bc');

    // Read from a different cwd/baseDir-independent explicit projectRoot
    const readRoot = tryRealpathNative(projectRoot)!;
    const readBack = readDeploymentTomlInPath(tomlPath, projectRoot);
    expect(readBack.cells[0].location.file).toBe(path.join(readRoot, 'build', 'release dir', 'my contract.bc'));
    expect(readBack.cells[0].enableTypeId).toBe(true);

    // Relative binFilePath input is also stored relative to baseDir
    generateDeploymentTomlInPath({ ...options, binFilePath: 'build/rel.bc' }, tomlPath, projectRoot);
    expect(readDeploymentTomlInPath(tomlPath, projectRoot).cells[0].location.file).toBe(
      path.join(readRoot, 'build', 'rel.bc'),
    );
  });

  it('remains backward compatible with legacy absolute paths in deployment.toml', () => {
    const legacyAbs = path.join(projectRoot, 'legacy abs', 'old-contract');
    const tomlPath = path.join(projectRoot, 'deployment.toml');
    generateDeploymentTomlInPath(
      { name: 'old-contract', binFilePath: legacyAbs, enableTypeId: false, lockScript: LOCK_SCRIPT },
      tomlPath,
      projectRoot,
    );

    // Write a legacy record directly with an absolute path outside the project root
    const outsideAbs = path.join(os.tmpdir(), `legacy outside ${Date.now()}`, 'wots-c-lock');
    fs.writeFileSync(
      tomlPath,
      toml.stringify({
        cells: [{ name: 'wots-c-lock', enable_type_id: false, location: { file: outsideAbs } }],
        lock: { code_hash: LOCK_SCRIPT.codeHash, args: LOCK_SCRIPT.args, hash_type: LOCK_SCRIPT.hashType },
      } as never),
    );

    const readBack = readDeploymentTomlInPath(tomlPath, projectRoot);
    expect(readBack.cells[0].location.file).toBe(outsideAbs);

    // Foreign Windows absolute paths (drive-qualified and UNC) are preserved verbatim on POSIX too
    for (const foreign of ['C:\\Users\\dev\\contract.bc', 'D:/work/contract.bc', '\\\\server\\share\\contract.bc']) {
      fs.writeFileSync(
        tomlPath,
        toml.stringify({
          cells: [{ name: 'c', enable_type_id: false, location: { file: foreign } }],
          lock: { code_hash: LOCK_SCRIPT.codeHash, args: LOCK_SCRIPT.args, hash_type: LOCK_SCRIPT.hashType },
        } as never),
      );
      expect(readDeploymentTomlInPath(tomlPath, projectRoot).cells[0].location.file).toBe(foreign);
    }
  });

  it('preserves file identity for symlink followed by .. and prefers portable artifact aliases', () => {
    if (process.platform === 'win32') return;
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb identity test '));
    try {
      // 1) symlink/.. identity: link points to realA/sub so link/../artifact.bc is realA/artifact.bc,
      // NOT lexical normalize's <project>/artifact.bc (which has different contents).
      const project = path.join(baseDir, 'project');
      fs.mkdirSync(path.join(project, 'realA', 'sub'), { recursive: true });
      fs.writeFileSync(path.join(project, 'artifact.bc'), 'lexical-wrong-file');
      fs.writeFileSync(path.join(project, 'realA', 'artifact.bc'), 'physical-right-file');
      fs.symlinkSync(path.join(project, 'realA', 'sub'), path.join(project, 'link'), 'dir');

      const trickyInput = project + path.sep + 'link' + path.sep + '..' + path.sep + 'artifact.bc';
      const tomlPath = path.join(project, 'deployment.toml');
      generateDeploymentTomlInPath(
        { name: 'tricky', binFilePath: trickyInput, enableTypeId: false, lockScript: LOCK_SCRIPT },
        tomlPath,
        project,
      );
      const readBack = readDeploymentTomlInPath(tomlPath, project);
      expect(fs.readFileSync(readBack.cells[0].location.file, 'utf8')).toBe('physical-right-file');

      // 2) Stable artifact alias inside project (symlink to external cache with per-checkout layout)
      const cache1 = path.join(baseDir, 'cache-layout-one');
      fs.mkdirSync(cache1, { recursive: true });
      fs.writeFileSync(path.join(cache1, 'bin'), 'cache-one');
      const stableAlias = path.join(project, 'build', 'current-contract');
      fs.mkdirSync(path.dirname(stableAlias), { recursive: true });
      fs.symlinkSync(path.join(cache1, 'bin'), stableAlias);

      generateDeploymentTomlInPath(
        { name: 'aliased', binFilePath: stableAlias, enableTypeId: false, lockScript: LOCK_SCRIPT },
        tomlPath,
        project,
      );
      const rawParsed = toml.parse(fs.readFileSync(tomlPath, 'utf8')) as unknown as {
        cells: { location: { file: string } }[];
      };
      expect(rawParsed.cells[0].location.file).toBe('build/current-contract');

      // Round-trip on a second checkout whose symlink alias points to a different cache directory
      const checkout2 = path.join(baseDir, 'checkout-two');
      const cache2 = path.join(baseDir, 'cache-layout-two');
      fs.mkdirSync(path.join(checkout2, 'build'), { recursive: true });
      fs.mkdirSync(cache2, { recursive: true });
      fs.writeFileSync(path.join(cache2, 'bin'), 'cache-two');
      fs.symlinkSync(path.join(cache2, 'bin'), path.join(checkout2, 'build', 'current-contract'));

      const resolved2 = readDeploymentTomlInPath(tomlPath, checkout2).cells[0].location.file;
      expect(resolved2).toBe(path.join(tryRealpathNative(checkout2)!, 'build', 'current-contract'));
      expect(fs.readFileSync(resolved2, 'utf8')).toBe('cache-two');

      // 3) Legacy local absolute path with symlink/.. is preserved verbatim on read
      const legacyTomlPath = path.join(project, 'legacy-abs.toml');
      const legacyAbsRaw = project + path.sep + 'link' + path.sep + '..' + path.sep + 'artifact.bc';
      fs.writeFileSync(
        legacyTomlPath,
        toml.stringify({
          cells: [{ name: 'legacy', enable_type_id: false, location: { file: legacyAbsRaw } }],
          lock: { code_hash: LOCK_SCRIPT.codeHash, args: LOCK_SCRIPT.args, hash_type: LOCK_SCRIPT.hashType },
        } as never),
      );
      const legacyRead = readDeploymentTomlInPath(legacyTomlPath, project).cells[0].location.file;
      expect(legacyRead).toBe(legacyAbsRaw); // stored spelling unchanged (no path.normalize collapse)
      expect(fs.readFileSync(legacyRead, 'utf8')).toBe('physical-right-file');

      // 4) Combined root alias + artifact symlink + sibling artifact outside project, relocated to another workspace
      const ws1 = path.join(baseDir, 'ws-one');
      fs.mkdirSync(path.join(ws1, 'proj', 'build'), { recursive: true });
      fs.symlinkSync(path.join(ws1, 'proj'), path.join(ws1, 'proj-alias'), 'dir');
      fs.mkdirSync(path.join(ws1, 'shared'), { recursive: true });
      fs.writeFileSync(path.join(ws1, 'shared', 'sibling.bc'), 'sibling-one');
      const ws1Cache = path.join(baseDir, 'ws-one-cache');
      fs.mkdirSync(ws1Cache, { recursive: true });
      fs.writeFileSync(path.join(ws1Cache, 'code.bc'), 'ws-one-cache-code');
      fs.symlinkSync(path.join(ws1Cache, 'code.bc'), path.join(ws1, 'proj', 'build', 'current'));

      // Root alias + artifact symlink: keep portable in-project alias `build/current` (not physical cache path)
      const tomlAlias = path.join(ws1, 'alias.toml');
      generateDeploymentTomlInPath(
        {
          name: 'cur',
          binFilePath: path.join(ws1, 'proj-alias', 'build', 'current'),
          enableTypeId: false,
          lockScript: LOCK_SCRIPT,
        },
        tomlAlias,
        path.join(ws1, 'proj'),
      );
      expect(
        (toml.parse(fs.readFileSync(tomlAlias, 'utf8')) as unknown as { cells: { location: { file: string } }[] })
          .cells[0].location.file,
      ).toBe('build/current');

      // Sibling artifact via root-alias parent + `..`: consistent physical relative path `../shared/sibling.bc`
      const tomlSibling = path.join(ws1, 'sibling.toml');
      const siblingInput =
        path.join(ws1, 'proj-alias') + path.sep + '..' + path.sep + 'shared' + path.sep + 'sibling.bc';
      generateDeploymentTomlInPath(
        { name: 'sibling', binFilePath: siblingInput, enableTypeId: false, lockScript: LOCK_SCRIPT },
        tomlSibling,
        path.join(ws1, 'proj'),
      );
      const siblingStored = (
        toml.parse(fs.readFileSync(tomlSibling, 'utf8')) as unknown as { cells: { location: { file: string } }[] }
      ).cells[0].location.file;
      expect(siblingStored).toBe('../shared/sibling.bc');

      // Relocate to ws-two with different cache location and contents: both records remain portable
      const ws2 = path.join(baseDir, 'ws-two');
      fs.mkdirSync(path.join(ws2, 'proj', 'build'), { recursive: true });
      fs.symlinkSync(path.join(ws2, 'proj'), path.join(ws2, 'proj-alias'), 'dir');
      fs.mkdirSync(path.join(ws2, 'shared'), { recursive: true });
      fs.writeFileSync(path.join(ws2, 'shared', 'sibling.bc'), 'sibling-two');
      const ws2Cache = path.join(baseDir, 'ws-two-cache');
      fs.mkdirSync(ws2Cache, { recursive: true });
      fs.writeFileSync(path.join(ws2Cache, 'code.bc'), 'ws-two-cache-code');
      fs.symlinkSync(path.join(ws2Cache, 'code.bc'), path.join(ws2, 'proj', 'build', 'current'));

      expect(
        fs.readFileSync(readDeploymentTomlInPath(tomlAlias, path.join(ws2, 'proj')).cells[0].location.file, 'utf8'),
      ).toBe('ws-two-cache-code');
      expect(
        fs.readFileSync(readDeploymentTomlInPath(tomlSibling, path.join(ws2, 'proj')).cells[0].location.file, 'utf8'),
      ).toBe('sibling-two');
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('stores clean in-project relative paths when target goes through a symlink alias and round-trips elsewhere', () => {
    if (process.platform === 'win32') return;
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb symlink test '));
    try {
      const physicalProject = path.join(baseDir, 'physical project');
      const aliasPath = path.join(baseDir, 'project-alias');
      fs.mkdirSync(path.join(physicalProject, 'build'), { recursive: true });
      fs.writeFileSync(path.join(physicalProject, 'build', 'my contract'), 'bin');
      fs.symlinkSync(physicalProject, aliasPath, 'dir');

      const tomlPath = path.join(physicalProject, 'deployment.toml');
      // Target passed via absolute symlink alias while baseDir is physical cwd
      generateDeploymentTomlInPath(
        {
          name: 'my contract',
          binFilePath: path.join(aliasPath, 'build', 'my contract'),
          enableTypeId: false,
          lockScript: LOCK_SCRIPT,
        },
        tomlPath,
        physicalProject,
      );
      const parsed = toml.parse(fs.readFileSync(tomlPath, 'utf8')) as unknown as {
        cells: { location: { file: string } }[];
      };
      expect(parsed.cells[0].location.file).toBe('build/my contract');

      // And inverse: physical target with alias baseDir
      generateDeploymentTomlInPath(
        {
          name: 'my contract',
          binFilePath: path.join(physicalProject, 'build', 'my contract'),
          enableTypeId: false,
          lockScript: LOCK_SCRIPT,
        },
        tomlPath,
        aliasPath,
      );
      expect(readDeploymentTomlInPath(tomlPath, physicalProject).cells[0].location.file).toBe(
        path.join(tryRealpathNative(physicalProject)!, 'build', 'my contract'),
      );

      // Round-trip on a different project location (e.g. teammate checkout) resolves cleanly there
      const otherCheckout = path.join(baseDir, 'other teammate checkout');
      fs.mkdirSync(path.join(otherCheckout, 'build'), { recursive: true });
      const expectedBin = path.join(tryRealpathNative(otherCheckout)!, 'build', 'my contract');
      fs.writeFileSync(expectedBin, 'bin');
      expect(readDeploymentTomlInPath(tomlPath, otherCheckout).cells[0].location.file).toBe(expectedBin);
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });

  it('preserves project-internal directory aliases on relocation and resolves cross-parent root aliases consistently', () => {
    if (process.platform === 'win32') return;
    const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb dir alias test '));
    try {
      // A) Directory symlink alias `build/current` -> per-checkout external cache, passed via root alias
      const ws1 = path.join(baseDir, 'ws1');
      fs.mkdirSync(path.join(ws1, 'proj', 'build'), { recursive: true });
      fs.symlinkSync(path.join(ws1, 'proj'), path.join(ws1, 'root-alias'), 'dir');
      const cache1 = path.join(baseDir, 'cache-one-dir');
      fs.mkdirSync(cache1, { recursive: true });
      fs.writeFileSync(path.join(cache1, 'counter.bc'), 'counter-cache-one');
      fs.symlinkSync(cache1, path.join(ws1, 'proj', 'build', 'current'), 'dir');

      const dirAliasToml = path.join(baseDir, 'dir-alias.toml');
      const dirAliasInput =
        path.join(ws1, 'root-alias') + path.sep + 'build' + path.sep + 'current' + path.sep + 'counter.bc';
      generateDeploymentTomlInPath(
        { name: 'counter', binFilePath: dirAliasInput, enableTypeId: false, lockScript: LOCK_SCRIPT },
        dirAliasToml,
        path.join(ws1, 'proj'),
      );
      const parsed = toml.parse(fs.readFileSync(dirAliasToml, 'utf8')) as unknown as {
        cells: { location: { file: string } }[];
      };
      expect(parsed.cells[0].location.file).toBe('build/current/counter.bc');

      const ws2 = path.join(baseDir, 'ws2');
      fs.mkdirSync(path.join(ws2, 'proj', 'build'), { recursive: true });
      fs.symlinkSync(path.join(ws2, 'proj'), path.join(ws2, 'root-alias'), 'dir');
      const cache2 = path.join(baseDir, 'cache-two-dir');
      fs.mkdirSync(cache2, { recursive: true });
      fs.writeFileSync(path.join(cache2, 'counter.bc'), 'counter-cache-two');
      fs.symlinkSync(cache2, path.join(ws2, 'proj', 'build', 'current'), 'dir');

      const readDirAlias = readDeploymentTomlInPath(dirAliasToml, path.join(ws2, 'root-alias')).cells[0].location.file;
      expect(fs.readFileSync(readDirAlias, 'utf8')).toBe('counter-cache-two');

      // B) Cross-parent root alias: symlink in wsCross points to project in a DIFFERENT parent directory
      const wsCross = path.join(baseDir, 'ws-cross');
      const elsewhere = path.join(baseDir, 'elsewhere');
      fs.mkdirSync(wsCross, { recursive: true });
      fs.mkdirSync(path.join(elsewhere, 'proj'), { recursive: true });
      fs.symlinkSync(path.join(elsewhere, 'proj'), path.join(wsCross, 'proj-link'), 'dir');
      fs.mkdirSync(path.join(wsCross, 'shared'), { recursive: true });
      fs.writeFileSync(path.join(wsCross, 'shared', 'coin.bc'), 'wrong-alias-parent-coin');
      fs.mkdirSync(path.join(elsewhere, 'shared'), { recursive: true });
      fs.writeFileSync(path.join(elsewhere, 'shared', 'coin.bc'), 'right-physical-parent-coin');

      const crossToml = path.join(baseDir, 'cross.toml');
      const crossBase = path.join(wsCross, 'proj-link');
      const crossInput = crossBase + path.sep + '..' + path.sep + 'shared' + path.sep + 'coin.bc';
      generateDeploymentTomlInPath(
        { name: 'coin', binFilePath: crossInput, enableTypeId: false, lockScript: LOCK_SCRIPT },
        crossToml,
        crossBase,
      );
      const crossRead = readDeploymentTomlInPath(crossToml, crossBase).cells[0].location.file;
      expect(fs.readFileSync(crossRead, 'utf8')).toBe('right-physical-parent-coin');

      // C) Legacy relative record containing `symlink/..` is read via OS traversal, not lexical collapse
      const proj = path.join(ws1, 'proj');
      fs.mkdirSync(path.join(proj, 'realA', 'sub'), { recursive: true });
      fs.symlinkSync(path.join(proj, 'realA', 'sub'), path.join(proj, 'link'), 'dir');
      fs.writeFileSync(path.join(proj, 'coin.bc'), 'legacy-lexical-wrong');
      fs.writeFileSync(path.join(proj, 'realA', 'coin.bc'), 'legacy-physical-right');

      const legacyRelToml = path.join(baseDir, 'legacy-rel.toml');
      fs.writeFileSync(
        legacyRelToml,
        toml.stringify({
          cells: [{ name: 'c', enable_type_id: false, location: { file: 'link/../coin.bc' } }],
          lock: { code_hash: LOCK_SCRIPT.codeHash, args: LOCK_SCRIPT.args, hash_type: LOCK_SCRIPT.hashType },
        } as never),
      );
      const legacyRelRead = readDeploymentTomlInPath(legacyRelToml, proj).cells[0].location.file;
      expect(fs.readFileSync(legacyRelRead, 'utf8')).toBe('legacy-physical-right');

      // D) Composed fixture 1: directory alias `shortcut` -> build/sub + parent traversal + checkout-local
      // file alias `build/counter.bc` -> external cache. Stored spelling must be `build/counter.bc`.
      const projD = path.join(baseDir, 'proj-d');
      fs.mkdirSync(path.join(projD, 'build', 'sub'), { recursive: true });
      fs.symlinkSync(path.join(projD, 'build', 'sub'), path.join(projD, 'shortcut'), 'dir');
      const cacheD1 = path.join(baseDir, 'cache-d-one');
      fs.mkdirSync(cacheD1, { recursive: true });
      fs.writeFileSync(path.join(cacheD1, 'counter.bc'), 'composed1-cache-one');
      fs.symlinkSync(path.join(cacheD1, 'counter.bc'), path.join(projD, 'build', 'counter.bc'));

      const composed1Toml = path.join(baseDir, 'composed1.toml');
      const composed1Input = path.join(projD, 'shortcut') + path.sep + '..' + path.sep + 'counter.bc';
      generateDeploymentTomlInPath(
        { name: 'counter', binFilePath: composed1Input, enableTypeId: false, lockScript: LOCK_SCRIPT },
        composed1Toml,
        projD,
      );
      const stored1 = (
        toml.parse(fs.readFileSync(composed1Toml, 'utf8')) as unknown as { cells: { location: { file: string } }[] }
      ).cells[0].location.file;
      expect(stored1).toBe('build/counter.bc');

      const projD2 = path.join(baseDir, 'proj-d-relocated');
      fs.mkdirSync(path.join(projD2, 'build'), { recursive: true });
      const cacheD2 = path.join(baseDir, 'cache-d-two');
      fs.mkdirSync(cacheD2, { recursive: true });
      fs.writeFileSync(path.join(cacheD2, 'counter.bc'), 'composed1-cache-two');
      fs.symlinkSync(path.join(cacheD2, 'counter.bc'), path.join(projD2, 'build', 'counter.bc'));
      const read1 = readDeploymentTomlInPath(composed1Toml, projD2).cells[0].location.file;
      expect(fs.readFileSync(read1, 'utf8')).toBe('composed1-cache-two');

      // E) Composed fixture 2: `build/debug/../coin.bc` normalizes to `build/coin.bc` and stores the
      // normalized spelling so a checkout WITHOUT `build/debug` can still open the artifact.
      const projE = path.join(baseDir, 'proj-e');
      fs.mkdirSync(path.join(projE, 'build', 'debug'), { recursive: true });
      fs.writeFileSync(path.join(projE, 'build', 'coin.bc'), 'composed2-coin');

      const composed2Toml = path.join(baseDir, 'composed2.toml');
      const composed2Input = path.join(projE, 'build') + path.sep + 'debug' + path.sep + '..' + path.sep + 'coin.bc';
      generateDeploymentTomlInPath(
        { name: 'coin', binFilePath: composed2Input, enableTypeId: false, lockScript: LOCK_SCRIPT },
        composed2Toml,
        projE,
      );
      const stored2 = (
        toml.parse(fs.readFileSync(composed2Toml, 'utf8')) as unknown as { cells: { location: { file: string } }[] }
      ).cells[0].location.file;
      expect(stored2).toBe('build/coin.bc');

      const projE2 = path.join(baseDir, 'proj-e-relocated-no-debug');
      fs.mkdirSync(path.join(projE2, 'build'), { recursive: true });
      fs.writeFileSync(path.join(projE2, 'build', 'coin.bc'), 'composed2-coin-checkout2');
      const read2 = readDeploymentTomlInPath(composed2Toml, projE2).cells[0].location.file;
      expect(fs.readFileSync(read2, 'utf8')).toBe('composed2-coin-checkout2');
    } finally {
      fs.rmSync(baseDir, { recursive: true, force: true });
    }
  });
});

describe('generateScriptInfoJsonFile merging', () => {
  it('merges same-network records and preserves other networks on partial deployments', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb scripts json '));
    try {
      const file = path.join(tmp, 'scripts.json');
      const baseEntry = (hash: string) => ({
        codeHash: hash as `0x${string}`,
        hashType: 'data2' as const,
        cellDeps: [],
      });
      generateScriptInfoJsonFile(
        Network.devnet,
        { alpha: baseEntry('0x' + '11'.repeat(32)), beta: baseEntry('0x' + '22'.repeat(32)) },
        file,
      );
      generateScriptInfoJsonFile(Network.testnet, { alpha: baseEntry('0x' + 'aa'.repeat(32)) }, file);
      // Partial run only updates beta (and adds gamma); alpha must stay untouched
      generateScriptInfoJsonFile(
        Network.devnet,
        { beta: baseEntry('0x' + '33'.repeat(32)), gamma: baseEntry('0x' + '44'.repeat(32)) },
        file,
      );

      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(written.devnet.alpha.codeHash).toBe('0x' + '11'.repeat(32));
      expect(written.devnet.beta.codeHash).toBe('0x' + '33'.repeat(32));
      expect(written.devnet.gamma.codeHash).toBe('0x' + '44'.repeat(32));
      expect(written.testnet.alpha.codeHash).toBe('0x' + 'aa'.repeat(32));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('full Cell capacity calculations and migration metadata', () => {
  it('computes data-only vs full minimum Cell capacity (61 CKB secp256k1 lock, 126 CKB with Type ID)', () => {
    const dataBytes = BigInt(47380);
    expect(computeDataOccupiedCapacityShannons(dataBytes)).toBe(BigInt(47380) * BigInt(100000000));

    // 61 CKB structural overhead without type script (8 + 53 + 0)
    const plainMin = computeMinCellCapacityShannons(LOCK_SCRIPT, undefined, dataBytes);
    expect(plainMin).toBe((dataBytes + BigInt(61)) * BigInt(100000000));

    // 126 CKB structural overhead with 32-byte args Type ID script (8 + 53 + 65)
    const typeIdMin = computeMinCellCapacityShannons(LOCK_SCRIPT, TYPE_ID_SCRIPT, dataBytes);
    expect(typeIdMin).toBe((dataBytes + BigInt(126)) * BigInt(100000000));
    expect(typeIdMin - computeDataOccupiedCapacityShannons(dataBytes)).toBe(BigInt(126) * BigInt(100000000));
  });

  it('round-trips new migration fields and stays compatible with legacy migration JSON', () => {
    const legacyRecipe = deploymentRecipeFromJson({
      cell_recipes: [
        {
          name: 'c.bc',
          tx_hash: '0x' + 'ab'.repeat(32),
          index: 0,
          occupied_capacity: 12300000000,
          data_hash: '0x' + 'cd'.repeat(32),
        },
      ],
      dep_group_recipes: [],
    });
    expect(legacyRecipe.cellRecipes[0].minCellCapacity).toBeUndefined();
    expect(legacyRecipe.cellRecipes[0].cellCapacity).toBeUndefined();

    const withFull = deploymentRecipeFromJson({
      cell_recipes: [
        {
          name: 'c.bc',
          tx_hash: '0x' + 'ab'.repeat(32),
          index: 0,
          occupied_capacity: 4738000000000,
          min_cell_capacity: '4874000000000',
          cell_capacity: '5000000000000',
          data_hash: '0x' + 'cd'.repeat(32),
          type_id: '0x' + 'ef'.repeat(32),
        },
      ],
      dep_group_recipes: [],
    });
    expect(BigInt(withFull.cellRecipes[0].minCellCapacity!)).toBe(BigInt(4874000000000));
    const json = deploymentRecipeToJson(withFull);
    expect(json.cell_recipes[0].min_cell_capacity).toBe('4874000000000');
    expect(json.cell_recipes[0].cell_capacity).toBe('5000000000000');
    expect(json.cell_recipes[0].occupied_capacity).toBe(4738000000000);

    // Round-trip through actual files
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb-mig-'));
    try {
      const filePath = path.join(tmp, '2026-01-01-000000.json');
      generateDeploymentMigrationFileInPath(withFull, filePath);
      const loaded = readDeploymentMigrationFile(filePath);
      expect(loaded.cellRecipes[0]).toEqual(withFull.cellRecipes[0]);

      // Values above Number.MAX_SAFE_INTEGER stay exact via decimal-string JSON fields
      const hugeShannons = '9007199254740993';
      const hugeRecipe = withFull;
      hugeRecipe.cellRecipes[0].cellCapacity = '0x' + BigInt(hugeShannons).toString(16);
      expect(deploymentRecipeToJson(hugeRecipe).cell_recipes[0].cell_capacity).toBe(hugeShannons);
      expect(BigInt(deploymentRecipeFromJson(deploymentRecipeToJson(hugeRecipe)).cellRecipes[0].cellCapacity!)).toBe(
        BigInt(hugeShannons),
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it.each([
    [true, false, false, 'requires --type-id'],
    [false, true, false, 'Omit --type-id'],
    [true, true, true, 'history changed'],
    [false, true, true, 'history changed'],
  ] as const)(
    'checks all fork histories before submitting the first file (previous %s requested %s firstOnly %s)',
    async (previous, requested, firstOnly, message) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-mode-'));
      const read = jest.spyOn(fork, 'readForkState').mockReturnValue({} as fork.ForkState);
      try {
        const dir = path.join(tmp, 'devnet', 'second.bc', 'migrations');
        fs.mkdirSync(dir, { recursive: true });
        const hash = '0x' + '11'.repeat(32);
        fs.writeFileSync(
          path.join(dir, '2026-01-01-000000.json'),
          JSON.stringify({
            cell_recipes: [
              {
                name: 'second.bc',
                tx_hash: hash,
                data_hash: hash,
                index: 0,
                occupied_capacity: 1,
                type_id: previous ? hash : undefined,
              },
            ],
            dep_group_recipes: [],
          }),
        );
        // A per-item implementation would try to open this missing first file before it saw the second history.
        const files = ['first.bc', 'second.bc'].map((name) => path.join(tmp, name));
        await expect(
          deployBinaries(tmp, files, hash, requested, { network: Network.devnet, reserved: new Set(), firstOnly }),
        ).rejects.toThrow(message);
      } finally {
        read.mockRestore();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it.each(['linked', 'ambiguous'])(
    'rejects %s fork history before the first SDK call with fork-specific guidance',
    async (kind) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-history-'));
      const read = jest.spyOn(fork, 'readForkState').mockReturnValue({} as fork.ForkState);
      try {
        const dir = path.join(tmp, 'devnet', 'second.bc', 'migrations');
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        if (kind === 'linked') {
          const real = path.join(tmp, 'history');
          fs.mkdirSync(real);
          fs.symlinkSync(real, dir, process.platform === 'win32' ? 'junction' : 'dir');
        } else fs.mkdirSync(dir);
        const hash = '0x' + '11'.repeat(32);
        for (const day of kind === 'linked' ? ['01'] : ['01', '02']) {
          fs.writeFileSync(
            path.join(dir, '2026-01-' + day + '-000000.json'),
            JSON.stringify({
              cell_recipes: [
                {
                  name: 'second.bc',
                  tx_hash: hash,
                  index: 0,
                  occupied_capacity: 1,
                  data_hash: hash,
                  type_id: day === '01' ? hash : undefined,
                },
              ],
              dep_group_recipes: [],
            }),
          );
        }
        const run = deployBinaries(
          tmp,
          ['first.bc', 'second.bc'].map((name) => path.join(tmp, name)),
          hash,
          true,
          { network: Network.devnet, reserved: new Set() },
        );
        await expect(run).rejects.toThrow(/fork history for second.bc.*fresh --output/);
        await expect(run).rejects.not.toThrow('prepare upgrade');
      } finally {
        read.mockRestore();
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    },
  );

  it('deployBinary exposes exact full min capacity, output capacity, dataHash in recipe and scripts.json info', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb deploy bin '));
    try {
      const binPath = path.join(tmp, 'wots-c-lock');
      const bin = Buffer.alloc(47380, 0x7f);
      fs.writeFileSync(binPath, bin);

      const dataHex = ccc.hexFrom(bin);
      const expectedMinShannons = (BigInt(bin.length) + BigInt(126)) * BigInt(100000000);
      const actualOutputShannons = expectedMinShannons + BigInt(50) * BigInt(100000000);
      const tx = ccc.Transaction.from({
        outputs: [
          {
            lock: LOCK_SCRIPT,
            type: TYPE_ID_SCRIPT,
            capacity: actualOutputShannons,
          },
        ],
        outputsData: [dataHex],
      });
      const typeScript = tx.outputs[0].type!;
      const typeHash = ccc.Script.from(typeScript).hash();

      const mockCkb = {
        network: Network.testnet,
        feeRate: 1000,
        deployNewTypeIDScript: jest.fn().mockResolvedValue({
          txHash: '0x' + '12'.repeat(32),
          tx,
          scriptOutputCellIndex: 0,
          isTypeId: true,
          typeId: typeScript,
        }),
        waitForTxConfirm: jest.fn().mockResolvedValue(undefined),
      };

      const result = await deployBinary(tmp, binPath, '0x' + '99'.repeat(32), true, mockCkb as never);
      const cell = result.deploymentRecipe.cellRecipes[0];
      expect(BigInt(cell.occupiedCapacity)).toBe(BigInt(bin.length) * BigInt(100000000)); // data-only legacy
      expect(BigInt(cell.minCellCapacity!)).toBe(expectedMinShannons); // full min incl. 126 CKB overhead
      expect(BigInt(cell.cellCapacity!)).toBe(actualOutputShannons); // actual output capacity
      expect(cell.typeId).toBe(typeHash);

      // deployment.toml written by saveArtifacts should store relative path relative to cwd; verify toml separately here
      const { name, scriptsInfo } = getScriptInfoFrom(result.deploymentRecipe);
      expect(name).toBe('wots-c-lock');
      expect(scriptsInfo.codeHash).toBe(typeHash); // unchanged type-id semantics
      expect(scriptsInfo.hashType).toBe('type');
      expect(scriptsInfo.dataHash).toBe(ccc.hashCkb(dataHex)); // exposed dataHash
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('fork batch ownership', () => {
  let root: string;
  const names = ['a.bc', 'b.bc'];
  const hash = '0x' + '11'.repeat(32);
  const run = (typeId = false) =>
    deployBinaries(
      root,
      names.map((name) => path.join(root, name)),
      hash,
      typeId,
      { network: Network.devnet, reserved: new Set() },
    );
  function history(name: string, tx_hash: string, type_id?: string) {
    const dir = path.join(root, 'devnet', name, 'migrations');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, '2026-01-01-000000.json'),
      JSON.stringify({
        cell_recipes: [{ name, tx_hash, index: 0, occupied_capacity: 1, data_hash: hash, type_id }],
        dep_group_recipes: [],
      }),
    );
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-batch-'));
    for (const name of names) fs.writeFileSync(path.join(root, name), 'code');
    jest.spyOn(fork, 'readForkState').mockReturnValue({} as fork.ForkState);
    // The SDK constructor otherwise loads system scripts from the user's installed Devnet.
    jest
      .spyOn(devnetScripts, 'buildDevnetCCCClient')
      .mockReturnValue({} as ReturnType<typeof devnetScripts.buildDevnetCCCClient>);
    jest.spyOn(CKB.prototype, 'deployScript').mockRejectedValue(new Error('unexpected send'));
    jest.spyOn(CKB.prototype, 'upgradeTypeIdScript').mockRejectedValue(new Error('unexpected upgrade'));
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  it.each([false, true])('rejects a fork TOML without migration before any SDK call (Type ID %s)', async (typeId) => {
    const dir = path.join(root, 'devnet', 'b.bc');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'deployment.toml');
    fs.writeFileSync(file, 'prior binding');
    await expect(run(typeId)).rejects.toThrow(/Fork deployment.toml.*b.bc.*no matching migration/);
    expect(fs.readFileSync(file, 'utf8')).toBe('prior binding');
    expect(devnetScripts.buildDevnetCCCClient).not.toHaveBeenCalled();
  });
  it('checks a later fork binding for write access before starting the SDK', async () => {
    history('b.bc', hash);
    const toml = path.join(root, 'devnet', 'b.bc', 'deployment.toml');
    fs.writeFileSync(toml, 'prior');
    const access = fs.accessSync;
    jest.spyOn(fs, 'accessSync').mockImplementation((file, mode) => {
      if (String(file) === fs.realpathSync(toml) && mode === fs.constants.W_OK) throw new Error('binding not writable');
      access(file, mode);
    });
    await expect(run()).rejects.toThrow('binding not writable');
    expect(devnetScripts.buildDevnetCCCClient).not.toHaveBeenCalled();
    expect(fs.readFileSync(toml, 'utf8')).toBe('prior');
  });

  it.each(['cell', 'type', 'artifact'])('blocks duplicate %s claims before sending', async (kind) => {
    if (kind === 'artifact') {
      fs.unlinkSync(path.join(root, 'b.bc'));
      fs.linkSync(path.join(root, 'a.bc'), path.join(root, 'b.bc'));
    } else {
      history('a.bc', hash, hash);
      history('b.bc', kind === 'cell' ? hash : '0x' + '22'.repeat(32), kind === 'type' ? hash : '0x' + '33'.repeat(32));
    }
    await expect(run(kind !== 'artifact')).rejects.toThrow('Duplicate deployment');
    expect(CKB.prototype.deployScript).not.toHaveBeenCalled();
    expect(CKB.prototype.upgradeTypeIdScript).not.toHaveBeenCalled();
  });
  it.each([true, false])('rejects inconsistent exports (migration present %s)', async (present) => {
    if (present) history('b.bc', hash);
    fs.writeFileSync(path.join(root, 'scripts.json'), JSON.stringify({ devnet: { 'b.bc': { codeHash: 'wrong' } } }));
    await expect(run()).rejects.toThrow('no matching migration');
    expect(CKB.prototype.deployScript).not.toHaveBeenCalled();
  });
  it.each([
    ['0x0', true],
    ['00', true],
    [1, false],
    [null, false],
    ['', false],
  ] as const)('checks legacy fork output index %p', async (index, matches) => {
    const txHash = '0x' + 'ab'.repeat(32);
    history('a.bc', txHash);
    const outPoint = { txHash: '0x' + 'AB'.repeat(32), index };
    const script = { codeHash: hash, hashType: 'data2', cellDeps: [{ cellDep: { depType: 'code', outPoint } }] };
    fs.writeFileSync(path.join(root, 'scripts.json'), JSON.stringify({ devnet: { 'a.bc': script } }));
    await expect(run()).rejects.toThrow(matches ? 'unexpected send' : 'no matching migration');
    expect(CKB.prototype.deployScript).toHaveBeenCalledTimes(matches ? 1 : 0);
  });

  it.each([true, false])(
    'distinguishes lost replies from fee validation failures (broadcast %s)',
    async (broadcast) => {
      const client = new ccc.ClientPublicTestnet({ url: 'http://localhost:1', fallbacks: [] });
      const transport = jest.fn().mockRejectedValue(new Error('response lost'));
      client.sendTransactionNoCache = transport;
      jest.mocked(devnetScripts.buildDevnetCCCClient).mockReturnValue(client);
      const tx = ccc.Transaction.from({ outputs: [{ lock: LOCK_SCRIPT }], outputsData: ['0x01'] });
      jest.spyOn(tx, 'getFeeRate').mockResolvedValue(broadcast ? BigInt(0) : BigInt('999999999999'));
      jest.mocked(CKB.prototype.deployScript).mockImplementationOnce(async () => {
        await client.sendTransaction(tx);
        throw new Error('unexpected success');
      });
      await expect(run()).rejects.toMatchObject({
        details: {
          stoppedAt: 'a.bc',
          counts: { failed: broadcast ? 0 : 1, uncertain: broadcast ? 1 : 0, unattempted: 1 },
          releases: broadcast ? [{ id: 'a.bc', txHash: tx.hash(), status: 'uncertain', usable: false }] : [],
        },
      });
      expect(transport).toHaveBeenCalledTimes(broadcast ? 1 : 0);
    },
  );

  (process.platform === 'win32' ? it.skip : it)('preserves public script permissions across replacement', () => {
    const file = path.join(root, 'scripts.json');
    generateScriptInfoJsonFile(Network.devnet, {}, file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o666 & ~process.umask());
    fs.chmodSync(file, 0o640);
    generateScriptInfoJsonFile(Network.devnet, {}, file);
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  });

  it('reports the fork transaction to check on confirmation timeout', async () => {
    const tx = ccc.Transaction.from({ outputs: [{ lock: LOCK_SCRIPT }], outputsData: ['0x01'] });
    jest
      .mocked(CKB.prototype.deployScript)
      .mockResolvedValueOnce({ tx, txHash: hash, isTypeId: false, scriptOutputCellIndex: 0 });
    jest.spyOn(CKB.prototype, 'waitForTxConfirm').mockRejectedValue(new Error('timeout'));
    await expect(run()).rejects.toMatchObject({
      message: expect.stringContaining('Check ' + hash + ' on the fork before retrying'),
      details: { counts: { pending: 1, unattempted: 1 }, releases: [{ status: 'pending', txHash: hash }] },
    });
  });

  it.each(['cell', 'type'])('rejects an unselected competing fork %s before an upgrade', async (kind) => {
    const txHash = '0x' + 'ab'.repeat(32);
    const typeId = '0x' + 'cd'.repeat(32);
    history('b.bc', txHash, typeId);
    const point = { txHash: '0x' + 'AB'.repeat(32), index: kind === 'cell' ? '0x00' : 1 };
    const other = {
      codeHash: kind === 'type' ? '0x' + 'CD'.repeat(32) : hash,
      hashType: 'type',
      cellDeps: [{ cellDep: { depType: 'code', outPoint: point } }],
    };
    fs.writeFileSync(path.join(root, 'scripts.json'), JSON.stringify({ devnet: { other } }));
    await expect(run(true)).rejects.toThrow('Duplicate deployment ownership');
    expect(CKB.prototype.upgradeTypeIdScript).not.toHaveBeenCalled();
  });

  it('keeps a completed export usable when temporary file cleanup fails after replacement', async () => {
    const tx = ccc.Transaction.from({ outputs: [{ lock: LOCK_SCRIPT }], outputsData: ['0x01'] });
    jest
      .mocked(CKB.prototype.deployScript)
      .mockResolvedValueOnce({ tx, txHash: hash, isTypeId: false, scriptOutputCellIndex: 0 });
    jest.spyOn(CKB.prototype, 'waitForTxConfirm').mockResolvedValue(undefined);
    const remove = fs.rmSync;
    jest.spyOn(fs, 'rmSync').mockImplementation((file, opts) => {
      if (path.basename(String(file)).startsWith('scripts.json.')) throw new Error('cleanup failed');
      return remove(file, opts);
    });
    await expect(run()).rejects.toMatchObject({
      message: expect.stringContaining('was replaced'),
      details: {
        cleanupErrors: ['scripts.json: cleanup failed'],
        counts: { deployed: 1, failed: 0, unattempted: 1 },
        releases: [{ id: 'a.bc', status: 'confirmed', txHash: hash }],
      },
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(root, 'scripts.json'), 'utf8')).devnet['a.bc'].cellDeps[0].cellDep.outPoint
        .txHash,
    ).toBe(hash);
  });

  it.each(['output', 'data', 'index'])('rejects a live fork Cell inconsistent with the committed %s', async (kind) => {
    const tx = ccc.Transaction.from({ outputs: [{ lock: LOCK_SCRIPT }], outputsData: ['0x01'] });
    const outPoint = { txHash: tx.hash(), index: kind === 'index' ? 1 : 0 };
    const cell = ccc.Cell.from({
      outPoint,
      cellOutput:
        kind === 'output' ? { lock: LOCK_SCRIPT, capacity: tx.outputs[0].capacity + BigInt(1) } : tx.outputs[0],
      outputData: kind === 'data' ? '0x02' : '0x01',
    });
    const client = new ccc.ClientPublicTestnet({ url: 'http://localhost:1', fallbacks: [] });
    client.getTransactionNoCache = jest.fn().mockResolvedValue({ status: 'committed', transaction: tx });
    client.getCellLiveNoCache = jest.fn().mockResolvedValue(cell);
    jest.mocked(devnetScripts.buildDevnetCCCClient).mockReturnValue(client);
    await expect(new CKB({ network: Network.devnet }).confirmedLiveCell(outPoint)).resolves.toBeUndefined();
  });

  it('withdraws a fork Type ID before sending and restores only the confirmed live upgrade after an export failure', async () => {
    const file = path.join(root, 'scripts.json');
    const type = ccc.Script.from({ ...SYSTEM_TYPE_ID.script, args: hash });
    const name = 'a.bc';
    history(name, hash, type.hash());
    const previous = {
      codeHash: type.hash(),
      hashType: 'type',
      cellDeps: [{ cellDep: { depType: 'code', outPoint: { txHash: hash, index: 0 } } }],
    };
    const other = {
      codeHash: hash,
      hashType: 'data2',
      cellDeps: [{ cellDep: { depType: 'code', outPoint: { txHash: hash, index: 1 } } }],
    };
    fs.writeFileSync(file, JSON.stringify({ devnet: { [name]: previous, other } }));
    const scripts = () => JSON.parse(fs.readFileSync(file, 'utf8')).devnet;
    const tx = ccc.Transaction.from({
      outputs: [{ lock: LOCK_SCRIPT, type }],
      outputsData: [ccc.hexFrom(Buffer.from('code'))],
    });
    const txHash = tx.hash();
    const client = new ccc.ClientPublicTestnet({ url: 'http://localhost:1', fallbacks: [] });
    const send = jest.fn().mockImplementation(async () => {
      expect(scripts()[name]).toBeUndefined();
      return txHash;
    });
    client.sendTransactionNoCache = send;
    jest.mocked(devnetScripts.buildDevnetCCCClient).mockReturnValue(client);
    jest.mocked(CKB.prototype.upgradeTypeIdScript).mockImplementationOnce(async () => {
      await client.sendTransactionNoCache(tx);
      return { tx, txHash, typeId: type, isTypeId: true, scriptOutputCellIndex: 0 };
    });
    jest.spyOn(CKB.prototype, 'waitForTxConfirm').mockResolvedValue(undefined);
    const rename = fs.renameSync;
    let replacements = 0;
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'scripts.json' && ++replacements === 2) throw new Error('replacement failed');
      rename(from, to);
    });
    const upgrade = () =>
      deployBinaries(root, [path.join(root, name)], hash, true, { network: Network.devnet, reserved: new Set() });
    await expect(upgrade()).rejects.toThrow('replacement failed');
    expect(scripts()).toEqual({ other });
    client.getTransactionNoCache = jest.fn().mockResolvedValue({ status: 'committed', transaction: tx });
    client.getCellLiveNoCache = jest
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(
        ccc.Cell.from({ outPoint: { txHash, index: 0 }, cellOutput: tx.outputs[0], outputData: tx.outputsData[0] }),
      );
    await expect(upgrade()).rejects.toThrow('Cannot restore fork export');
    expect(scripts()[name]).toBeUndefined();
    await expect(upgrade()).resolves.toMatchObject({ releases: [{ status: 'unchanged', txHash }] });
    expect(scripts()[name].cellDeps[0].cellDep.outPoint.txHash).toBe(txHash);
    expect(send).toHaveBeenCalledTimes(1);
    expect(CKB.prototype.upgradeTypeIdScript).toHaveBeenCalledTimes(1);
  });

  it('preserves the first export if replacing the second one fails', async () => {
    const tx = ccc.Transaction.from({ outputs: [{ lock: LOCK_SCRIPT }], outputsData: ['0x010203'] });
    jest
      .mocked(CKB.prototype.deployScript)
      .mockResolvedValue({ tx, txHash: hash, isTypeId: false, scriptOutputCellIndex: 0 });
    jest.spyOn(CKB.prototype, 'waitForTxConfirm').mockResolvedValue(undefined);
    const rename = fs.renameSync;
    let replacements = 0;
    jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (path.basename(String(to)) === 'scripts.json' && ++replacements === 2) throw new Error('replacement failed');
      rename(from, to);
    });
    await expect(run()).rejects.toThrow('replacement failed');
    expect(Object.keys(JSON.parse(fs.readFileSync(path.join(root, 'scripts.json'), 'utf8')).devnet)).toEqual(['a.bc']);
    expect(fs.readdirSync(root).filter((name) => name.endsWith('.tmp'))).toEqual([]);
  });

  it('persists confirmed siblings before later SDK failures', async () => {
    const tx = ccc.Transaction.from({ outputs: [{ lock: LOCK_SCRIPT }], outputsData: ['0x010203'] });
    jest
      .mocked(CKB.prototype.deployScript)
      .mockResolvedValueOnce({ tx, txHash: hash, isTypeId: false, scriptOutputCellIndex: 0 });
    jest.spyOn(CKB.prototype, 'waitForTxConfirm').mockResolvedValue(undefined);
    await expect(run()).rejects.toMatchObject({
      details: { stoppedAt: 'b.bc', counts: { deployed: 1, failed: 1 }, releases: [{ id: 'a.bc', txHash: hash }] },
    });
    expect(
      JSON.parse(fs.readFileSync(path.join(root, 'scripts.json'), 'utf8')).devnet['a.bc'].cellDeps[0].cellDep.outPoint
        .txHash,
    ).toBe(hash);
    expect(fs.readdirSync(path.join(root, 'devnet', 'a.bc', 'migrations'))).toHaveLength(1);
  });
});
