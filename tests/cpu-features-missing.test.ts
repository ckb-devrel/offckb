import { execFileSync, spawnSync } from 'child_process';
import { createRequire } from 'module';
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
  fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'offckb-cpu-features-')));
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

  // Prove module resolution matches the intended scenario before running tests.
  expect(createRequire(cliPaths['missing-binary']).resolve('cpu-features')).toBe(
    path.join(cpuFeaturesDir, 'lib', 'index.js'),
  );
  expect(() => createRequire(cliPaths['absent-package']).resolve('cpu-features')).toThrow(
    /Cannot find module 'cpu-features'/,
  );

  // Only intercept outbound HTTP(S) requests to capture the chosen release URL
  // and exit cleanly before any network download starts.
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
}, 180000);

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
  return {
    ...env,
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

function runHelp(mode: Mode, runtime: string) {
  const isolatedHome = path.join(fixtureRoot, `home-help-${++runCounter}`);
  return spawnSync(runtime, ['-r', preloadPath, cliPaths[mode], '--help'], {
    cwd: path.dirname(cliPaths[mode]),
    env: childEnv(mode, isolatedHome),
    encoding: 'utf8',
    timeout: 15000,
  });
}

function runNodeInstallUntilDownload(mode: Mode, runtime: string) {
  const tag = `run-${++runCounter}`;
  const isolatedHome = path.join(fixtureRoot, `home-${tag}`);
  const urlFile = path.join(fixtureRoot, `url-${tag}.txt`);
  const hitFile = path.join(fixtureRoot, `hits-${tag}.txt`);
  const result = spawnSync(runtime, ['-r', preloadPath, cliPaths[mode], 'node', '0.208.0'], {
    cwd: path.dirname(cliPaths[mode]),
    env: {
      ...childEnv(mode, isolatedHome),
      OFFCKB_TEST_STOP_AT_DOWNLOAD: '1',
      OFFCKB_TEST_URL_FILE: urlFile,
      OFFCKB_TEST_HIT_FILE: hitFile,
    },
    encoding: 'utf8',
    timeout: 20000,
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
      { encoding: 'utf8', timeout: 10000 },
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
