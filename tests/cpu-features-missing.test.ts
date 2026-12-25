import { execFileSync, spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const root = path.resolve(__dirname, '..');
const cliPath = path.join(root, 'build/index.js');

let fixtureRoot: string;
let preloadPath: string;
let bunPath: string | undefined;

try {
  bunPath =
    execFileSync('which', ['bun'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || undefined;
} catch {
  bunPath = undefined;
}

const requireBun = process.env.OFFCKB_REQUIRE_BUN_TESTS === '1';
if (requireBun && !bunPath) {
  throw new Error('OFFCKB_REQUIRE_BUN_TESTS=1 requires bun on PATH, but bun was not found');
}

function cleanEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  delete env.NODE_NO_WARNINGS;
  return env;
}

beforeAll(() => {
  // Build here because the test suite runs before the build step in CI.
  execFileSync(process.execPath, [path.join(root, 'scripts/build.js')], { cwd: root, timeout: 120000 });

  fixtureRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'offckb-cpu-features-')));
  const cpuFeaturesDir = path.join(fixtureRoot, 'node_modules', 'cpu-features');
  fs.mkdirSync(path.join(cpuFeaturesDir, 'lib'), { recursive: true });
  // Mirror the real cpu-features package layout (lib/index.js:3 requiring the
  // native addon), deliberately omitting build/Release/cpufeatures.node just
  // like an unbuilt Bun optional dependency install.
  fs.writeFileSync(
    path.join(cpuFeaturesDir, 'package.json'),
    JSON.stringify({ name: 'cpu-features', version: '0.0.10', main: './lib/index' }),
  );
  fs.writeFileSync(
    path.join(cpuFeaturesDir, 'lib', 'index.js'),
    "'use strict';\n\nconst binding = require('../build/Release/cpufeatures.node');\n\nmodule.exports = binding.getCPUInfo;\n",
  );

  preloadPath = path.join(fixtureRoot, 'preload.cjs');
  fs.writeFileSync(
    preloadPath,
    `const path = require('path');
const Module = require('module');
const origLoad = Module._load;
Module._load = function(request, parent) {
  if (request === 'cpu-features') {
    if (process.env.OFFCKB_TEST_CPU_FEATURES_MODE === 'absent-package') {
      throw Object.assign(new Error("Cannot find module 'cpu-features'"), {
        code: 'MODULE_NOT_FOUND',
        requireStack: parent && parent.filename ? [parent.filename] : [],
      });
    }
    // Load the fixture's real lib/index.js so Node's CJS loader itself throws
    // MODULE_NOT_FOUND for ../build/Release/cpufeatures.node.
    return origLoad.call(
      this,
      path.join(process.env.OFFCKB_TEST_CPU_FEATURES_DIR, 'lib', 'index.js'),
      parent,
      false,
    );
  }
  return origLoad.apply(this, arguments);
};
if (process.env.OFFCKB_TEST_STOP_AT_DOWNLOAD === '1') {
  const fs = require('fs');
  const captureAndExit = function(target) {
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
}
`,
  );
});

afterAll(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function runHelp(mode: 'missing-binary' | 'absent-package', runtime: string) {
  const isolatedHome = path.join(fixtureRoot, 'home-help');
  return spawnSync(runtime, ['-r', preloadPath, cliPath, '--help'], {
    cwd: root,
    env: {
      ...cleanEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
      APPDATA: path.join(isolatedHome, 'AppData', 'Roaming'),
      OFFCKB_TEST_CPU_FEATURES_MODE: mode,
      OFFCKB_TEST_CPU_FEATURES_DIR: path.join(fixtureRoot, 'node_modules', 'cpu-features'),
    },
    encoding: 'utf8',
    timeout: 15000,
  });
}

function runNodeInstallUntilDownload(mode: 'missing-binary' | 'absent-package', runtime: string) {
  const tag = `${path.basename(runtime)}-${mode}`;
  const isolatedHome = path.join(fixtureRoot, `home-${tag}`);
  const urlFile = path.join(fixtureRoot, `url-${tag}.txt`);
  const result = spawnSync(runtime, ['-r', preloadPath, cliPath, 'node', '0.208.0'], {
    cwd: root,
    env: {
      ...cleanEnv(),
      HOME: isolatedHome,
      USERPROFILE: isolatedHome,
      XDG_CONFIG_HOME: path.join(isolatedHome, '.config'),
      XDG_DATA_HOME: path.join(isolatedHome, '.local', 'share'),
      APPDATA: path.join(isolatedHome, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(isolatedHome, 'AppData', 'Local'),
      OFFCKB_TEST_CPU_FEATURES_MODE: mode,
      OFFCKB_TEST_CPU_FEATURES_DIR: path.join(fixtureRoot, 'node_modules', 'cpu-features'),
      OFFCKB_TEST_STOP_AT_DOWNLOAD: '1',
      OFFCKB_TEST_URL_FILE: urlFile,
    },
    encoding: 'utf8',
    timeout: 20000,
  });
  const url = fs.existsSync(urlFile) ? fs.readFileSync(urlFile, 'utf8') : '';
  return { result, url, output: `${result.stdout}\n${result.stderr}` };
}

function expectedNodePackageName(): string {
  if (process.platform === 'win32') return 'ckb_v0.208.0_x86_64-pc-windows-msvc.zip';
  const arch = os.arch() === 'arm64' ? 'aarch64' : 'x86_64';
  const osName = process.platform === 'darwin' ? 'apple-darwin' : 'unknown-linux-gnu';
  const ext = process.platform === 'linux' ? 'tar.gz' : 'zip';
  return `ckb_v0.208.0_${arch}-${osName}-portable.${ext}`;
}

describe('missing cpu-features native binding (issue #252)', () => {
  it('fixture reproduces the exact MODULE_NOT_FOUND for ../build/Release/cpufeatures.node', () => {
    const result = spawnSync(
      process.execPath,
      ['-e', `require(${JSON.stringify(path.join(fixtureRoot, 'node_modules', 'cpu-features'))})`],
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
      const { result, url, output } = runNodeInstallUntilDownload(mode, process.execPath);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(output).not.toContain('cpufeatures.node');
      expect(url).toContain(`/v0.208.0/${expectedNodePackageName()}`);
      if (process.platform === 'win32') {
        // Windows never uses portable binaries and never calls cpu-features.
        expect(output).not.toContain('CPU feature detection unavailable');
      } else {
        expect(output).toContain('CPU feature detection unavailable, using portable binary');
      }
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

      const { result, url, output } = runNodeInstallUntilDownload(mode, bunPath!);
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
      expect(output).not.toContain('cpufeatures.node');
      expect(url).toContain(`/v0.208.0/${expectedNodePackageName()}`);
    },
  );
});
