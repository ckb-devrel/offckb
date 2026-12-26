import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = path.resolve(__dirname, '..');
type Mode = 'missing-binary' | 'absent-package';

let fixtureRoot: string;
let buildDir: string;
let preloadPath: string;
let runCounter = 0;
const cliPaths: Record<Mode, string> = { 'missing-binary': '', 'absent-package': '' };
let bunPath: string | undefined;

// Probe bun directly instead of POSIX-only `which` so Windows PATH setups work too.
const bunProbe = spawnSync('bun', ['--version'], { encoding: 'utf8' });
if (!bunProbe.error && bunProbe.status === 0) bunPath = 'bun';

const requireBun = process.env.OFFCKB_REQUIRE_BUN_TESTS === '1';
if (requireBun && !bunPath) {
  throw new Error('OFFCKB_REQUIRE_BUN_TESTS=1 requires bun on PATH, but bun was not found');
}

beforeAll(() => {
  // Keep this suite's compile/bundle outputs in a private directory inside
  // node_modules/.cache so NCC resolves root dependencies normally and parallel
  // suites (like cli-startup.test.ts) never race on a shared build/ or dist/.
  const cacheDir = path.join(root, 'node_modules', '.cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  buildDir = fs.mkdtempSync(path.join(cacheDir, 'offckb-cpu-features-test-'));
  fs.cpSync(path.join(root, 'package.json'), path.join(buildDir, 'package.json'));
  fs.cpSync(path.join(root, 'account'), path.join(buildDir, 'account'), { recursive: true });
  fs.cpSync(path.join(root, 'tools'), path.join(buildDir, 'tools'), { recursive: true });
  execFileSync(
    process.execPath,
    [
      path.join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
      '--project',
      path.join(root, 'tsconfig.json'),
      '--outDir',
      path.join(buildDir, 'dist'),
      '--declaration',
      'false',
    ],
    { cwd: root, timeout: 120000 },
  );
  // Build the self-contained bundle once into an isolated build directory.
  execFileSync(
    process.execPath,
    [
      path.join(root, 'node_modules', '@vercel', 'ncc', 'dist', 'ncc', 'cli.js'),
      'build',
      path.join(buildDir, 'dist', 'cli.js'),
      '-o',
      path.join(buildDir, 'bundle'),
      '--external',
      'cpu-features',
      '--external',
      '@anthropic-ai/sandbox-runtime',
      '--external',
      'npm',
    ],
    { cwd: root, timeout: 120000 },
  );

  // Pick a fixture parent whose directory ancestors do not contain a
  // node_modules/cpu-features package (TMPDIR itself may sit inside a checkout).
  const candidateBases = [os.tmpdir(), ...(process.platform === 'win32' ? [] : ['/tmp', '/var/tmp'])];
  const seenBases = new Set<string>();
  let selected = false;
  for (const base of candidateBases) {
    if (!fs.existsSync(base)) continue;
    const realBase = fs.realpathSync(base);
    if (seenBases.has(realBase)) continue;
    seenBases.add(realBase);
    if (setupFixtureLayoutsIn(realBase)) {
      selected = true;
      break;
    }
  }
  if (!selected) {
    throw new Error('Could not find a temporary fixture parent free of ancestor cpu-features packages');
  }
}, 180000);

function setupFixtureLayoutsIn(baseDir: string): boolean {
  fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(baseDir, 'offckb-cpu-features-')));
  // Place the self-contained bundle into two isolated node_modules layouts so
  // real package resolution (under both Node and Bun) finds our fixture or
  // nothing at all — no Module._load monkey-patch that Bun may bypass.
  for (const mode of ['missing-binary', 'absent-package'] as const) {
    const modeRoot = path.join(fixtureRoot, mode);
    const bundleDir = path.join(modeRoot, 'bundle');
    fs.mkdirSync(bundleDir, { recursive: true });
    fs.cpSync(path.join(buildDir, 'bundle', 'index.js'), path.join(bundleDir, 'index.js'));
    cliPaths[mode] = path.join(bundleDir, 'index.js');
  }

  const cpuFeaturesDir = path.join(fixtureRoot, 'missing-binary', 'node_modules', 'cpu-features');
  fs.mkdirSync(path.join(cpuFeaturesDir, 'lib'), { recursive: true });
  // Mirror the real cpu-features package layout (lib/index.js requiring the
  // native addon), deliberately omitting build/Release/cpufeatures.node just
  // like an unbuilt Bun optional dependency install. A marker line records that
  // this fixture file itself was evaluated.
  fs.writeFileSync(
    path.join(cpuFeaturesDir, 'package.json'),
    JSON.stringify({ name: 'cpu-features', version: '0.0.10', main: './lib/index' }),
  );
  fs.writeFileSync(
    path.join(cpuFeaturesDir, 'lib', 'index.js'),
    `'use strict';
if (process.env.OFFCKB_TEST_HIT_FILE) require('fs').appendFileSync(process.env.OFFCKB_TEST_HIT_FILE, 'fixture-entry\\n');
const binding = require('../build/Release/cpufeatures.node');
module.exports = binding.getCPUInfo;
`,
  );

  preloadPath = path.join(fixtureRoot, 'preload.cjs');
  fs.writeFileSync(
    preloadPath,
    `const fs = require('fs');
const captureAndExit = function() {
  return function(urlOrOptions) {
    const url = typeof urlOrOptions === 'string' ? urlOrOptions : urlOrOptions && urlOrOptions.href;
    fs.writeFileSync(process.env.OFFCKB_TEST_URL_FILE, String(url || ''));
    process.exit(0);
  };
};
require('http').request = captureAndExit();
require('http').get = captureAndExit();
require('https').request = captureAndExit();
require('https').get = captureAndExit();
`,
  );

  // Prove module resolution matches the intended scenario in clean
  // subprocesses using the same sanitized environment (no ambient NODE_PATH).
  const resolveScript = `process.stdout.write(require('module').createRequire(${JSON.stringify(cliPaths['missing-binary'])}).resolve('cpu-features'))`;
  const resolvedFixture = spawnSync(process.execPath, ['-e', resolveScript], {
    env: childEnv('missing-binary', path.join(fixtureRoot, 'preflight-home-1')),
    encoding: 'utf8',
    timeout: 10000,
  });

  const resolveAbsentScript = `require('module').createRequire(${JSON.stringify(cliPaths['absent-package'])}).resolve('cpu-features')`;
  const absentResolution = spawnSync(process.execPath, ['-e', resolveAbsentScript], {
    env: childEnv('absent-package', path.join(fixtureRoot, 'preflight-home-2')),
    encoding: 'utf8',
    timeout: 10000,
  });

  const clean =
    resolvedFixture.status === 0 &&
    resolvedFixture.stdout === path.join(cpuFeaturesDir, 'lib', 'index.js') &&
    absentResolution.status !== 0 &&
    absentResolution.stderr.includes("Cannot find module 'cpu-features'");

  if (!clean) {
    fs.rmSync(fixtureRoot, { recursive: true, force: true });
    return false;
  }
  return true;
}

afterAll(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
  if (buildDir) fs.rmSync(buildDir, { recursive: true, force: true });
});

function childEnv(mode: Mode, isolatedHome: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_NO_WARNINGS;
  delete env.LOG_LEVEL;
  delete env.OFFCKB_PLUGIN_HOME;
  delete env.NODE_PATH;
  return {
    ...env,
    FORCE_COLOR: '0',
    LOG_LEVEL: 'info',
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
    XDG_DATA_HOME: path.join(isolatedHome, '.local', 'share'),
    XDG_CACHE_HOME: path.join(isolatedHome, '.cache'),
    APPDATA: path.join(isolatedHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(isolatedHome, 'AppData', 'Local'),
    OFFCKB_PLUGIN_HOME: path.join(isolatedHome, 'plugins'),
  };
}

function runCliProcess(mode: Mode, runtime: string, cliArgs: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const isolatedHome = path.join(fixtureRoot, `home-run-${++runCounter}`);
  // Disable Bun's runtime auto-install so an absent cpu-features fixture cannot
  // be silently downloaded into the subprocess HOME cache from npm.
  const bunFlags = runtime === bunPath ? ['--no-install'] : [];
  return spawnSync(runtime, [...bunFlags, '-r', preloadPath, cliPaths[mode], ...cliArgs], {
    cwd: path.dirname(cliPaths[mode]),
    env: { ...childEnv(mode, isolatedHome), ...extraEnv },
    encoding: 'utf8',
    timeout: 20000,
  });
}

function runHelp(mode: Mode, runtime: string) {
  return runCliProcess(mode, runtime, ['--help']);
}

function runNodeInstallUntilDownload(mode: Mode, runtime: string) {
  const tag = `download-${++runCounter}`;
  const urlFile = path.join(fixtureRoot, `url-${tag}.txt`);
  const hitFile = path.join(fixtureRoot, `hits-${tag}.txt`);
  const result = runCliProcess(mode, runtime, ['node', '0.208.0'], {
    OFFCKB_TEST_STOP_AT_DOWNLOAD: '1',
    OFFCKB_TEST_URL_FILE: urlFile,
    OFFCKB_TEST_HIT_FILE: hitFile,
  });
  const url = fs.existsSync(urlFile) ? fs.readFileSync(urlFile, 'utf8') : '';
  const hits = fs.existsSync(hitFile) ? fs.readFileSync(hitFile, 'utf8') : '';
  return { result, url, hits, output: `${result.stdout}\n${result.stderr}` };
}

function expectedNodePackageName(): string {
  if (process.platform === 'win32') return 'ckb_v0.208.0_x86_64-pc-windows-msvc.zip';
  const arch = os.arch() === 'arm64' ? 'aarch64' : 'x86_64';
  const osName = process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu';
  const ext = process.platform === 'linux' ? 'tar.gz' : 'zip';
  return `ckb_v0.208.0_${arch}-${osName}-portable.${ext}`;
}

function expectFallbackPackageSelection(mode: Mode, run: ReturnType<typeof runNodeInstallUntilDownload>) {
  const { result, url, hits, output } = run;
  expect(result.error).toBeUndefined();
  expect(result.status).toBe(0);
  expect(output).not.toContain('cpufeatures.node');
  expect(url).toContain(`/v0.208.0/${expectedNodePackageName()}`);
  if (process.platform === 'win32') {
    // Windows never uses portable binaries and never calls cpu-features.
    expect(output).not.toContain('CPU feature detection unavailable');
  } else {
    // Prove the intended on-disk fixture layout was used: in missing-binary the
    // fixture lib/index.js executed (then failed on its missing .node); in
    // absent-package no cpu-features file exists to execute.
    expect(hits).toBe(mode === 'missing-binary' ? 'fixture-entry\n' : '');
    expect(output).toContain('CPU feature detection unavailable, using portable binary');
  }
}

describe('missing cpu-features native binding (issue #252)', () => {
  it('fixture reproduces the exact MODULE_NOT_FOUND for ../build/Release/cpufeatures.node', () => {
    const result = spawnSync(
      process.execPath,
      ['-e', `require(${JSON.stringify(path.join(fixtureRoot, 'missing-binary', 'node_modules', 'cpu-features'))})`],
      {
        env: childEnv('missing-binary', path.join(fixtureRoot, 'fixture-check-home')),
        encoding: 'utf8',
        timeout: 10000,
      },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Cannot find module '../build/Release/cpufeatures.node'");
    expect(result.stderr).toContain("code: 'MODULE_NOT_FOUND'");
  });

  it.each(['missing-binary', 'absent-package'] as const)('CLI startup and --help succeed with %s', (mode) => {
    const result = runHelp(mode, process.execPath);
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout).toContain('Usage: offckb');
  });

  it.each(['missing-binary', 'absent-package'] as const)(
    'node install download package selection does not crash with %s under Node',
    (mode) => {
      expectFallbackPackageSelection(mode, runNodeInstallUntilDownload(mode, process.execPath));
    },
  );

  const maybeBunIt = bunPath ? it : it.skip;
  maybeBunIt.each(['missing-binary', 'absent-package'] as const)(
    'bundled CLI runs under bun runtime with %s',
    (mode) => {
      const help = runHelp(mode, bunPath!);
      expect(help.error).toBeUndefined();
      expect(help.status).toBe(0);
      expect(help.stdout).toContain('Usage: offckb');
      expect(help.stderr).not.toContain('cpufeatures.node');

      expectFallbackPackageSelection(mode, runNodeInstallUntilDownload(mode, bunPath!));
    },
  );
});
