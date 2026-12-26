import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { Readable } from 'stream';
import { createHash } from 'crypto';
import { spawnSync } from 'child_process';

// Double insurance (D1 gate): an isolated plugin home must never resolve the
// real global bin directory (`which offckb`) for shims — a regression trips
// this wire by throwing, failing the test that triggered it.
jest.mock('child_process', () => {
  const actual = jest.requireActual('child_process');
  return {
    ...actual,
    spawnSync: (...args: unknown[]) => {
      const [cmd, cmdArgs] = args;
      if (
        (cmd === 'which' || cmd === 'where') &&
        Array.isArray(cmdArgs) &&
        (cmdArgs as readonly string[]).includes('offckb')
      ) {
        throw new Error('isolated plugin homes must never resolve the global shim directory');
      }
      return actual.spawnSync(...args);
    },
  };
});
import AdmZip from 'adm-zip';
import { Response as FetchResponse } from 'node-fetch';
import * as tar from 'tar';
import * as settingModule from '../src/cfg/setting';
import { parseToolDescriptor } from '../src/plugins/tool-descriptor';
import { downloadToolFile, extractToolBinary } from '../src/plugins/tool-install';
import { installNativeTool } from '../src/plugins/native';
import { installPlugin } from '../src/plugins/install';
import { readPluginManifest } from '../src/plugins/manifest';
import { acquirePlugin, getNativeBinaryPath, listPlugins, pluginStoragePaths, removePlugin } from '../src/plugins/store';
import { preparePluginExecution } from '../src/plugins/sandbox';
import { Request } from '../src/util/request';
import ckbCli from '../tools/ckb-cli.json';
import ckbDebugger from '../tools/ckb-debugger.json';
import { catalogEntry } from '../src/plugins/catalog';

let root: string;
let previousHome: string | undefined;
const bytes = Buffer.from('fixture executable');
const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');
function descriptor() {
  return {
    apiVersion: 1,
    name: 'native-probe',
    version: '1.0.0',
    command: 'native-probe',
    description: 'Native probe',
    // Windows entries must be .exe (enforced by the local installer).
    entry: process.platform === 'win32' ? 'bin/probe.exe' : 'bin/probe',
    permissions: [],
    execution: { args: [], env: {} },
    platforms: {
      [`${process.platform}-${process.arch}`]: {
        url: 'https://tools.example/probe',
        sha256: sha256(bytes),
        format: 'raw',
        executable: 'probe',
      },
    },
  };
}
const probeEntryName = () => (process.platform === 'win32' ? 'probe.exe' : 'probe');

function writeToolDir(value: unknown = descriptor(), binary: Buffer | string = bytes) {
  const dir = path.join(root, 'tool');
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'bin', probeEntryName()), binary, { mode: 0o755 });
  fs.writeFileSync(path.join(dir, 'offckb-tool.json'), JSON.stringify(value));
  return dir;
}
const writeDescriptor = writeToolDir; // alias for tests that only swap the descriptor
function mockDownload(binary = bytes) {
  return jest.spyOn(Request, 'fetch').mockImplementation(async () => new FetchResponse(Readable.from([binary])));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb native tool '));
  previousHome = process.env.OFFCKB_PLUGIN_HOME;
  process.env.OFFCKB_PLUGIN_HOME = path.join(root, 'home');
});
afterEach(() => {
  jest.restoreAllMocks();
  Request.transport = undefined;
  if (previousHome === undefined) delete process.env.OFFCKB_PLUGIN_HOME;
  else process.env.OFFCKB_PLUGIN_HOME = previousHome;
  fs.rmSync(root, { recursive: true, force: true });
});

it('ships a valid ckb-debugger catalog entry: four platforms, Windows .exe member, adoption metadata', () => {
  const entry = catalogEntry('ckb-debugger');
  expect(entry).toBeDefined();
  const tool = parseToolDescriptor(ckbDebugger, true);
  expect(Object.keys(tool.platforms!)).toEqual(['darwin-arm64', 'linux-arm64', 'linux-x64', 'win32-x64']);
  // Upstream publishes no Intel-macOS v1.1.2 asset: a missing platform must
  // surface as a clear install error, not a download 404.
  expect(tool.platforms!['darwin-x64']).toBeUndefined();
  // The Windows archive member is the real .exe (verified against the
  // upstream v1.1.2 archive).
  expect(tool.platforms!['win32-x64'].executable).toBe('ckb-debugger.exe');
  expect(entry!.install.minVersion).toBe('0.200.0');
  expect(entry!.install.legacyInstallDir).toBe('ckb-debugger');
});

it('ships a valid ckb-cli descriptor with pinned official assets, not an implicit installation', () => {
  const tool = parseToolDescriptor(ckbCli, true);
  expect(Object.keys(tool.platforms!)).toHaveLength(5);
  expect(tool.permissions).toEqual(['devnet-read']);
  expect(tool.execution.env.CKB_CLI_HOME).toBe('${plugin.dataPath}');
  expect(fs.existsSync(process.env.OFFCKB_PLUGIN_HOME!)).toBe(false);
});

it.each([
  [undefined, { args: [], env: {} }],
  [null, { args: [], env: {} }],
  [{}, { args: [], env: {} }],
  [{ args: ['--example'] }, { args: ['--example'], env: {} }],
  [{ env: { TOOL_HOME: '${plugin.dataPath}' } }, { args: [], env: { TOOL_HOME: '${plugin.dataPath}' } }],
])('defaults omitted execution fields independently: %j', (execution, expected) => {
  expect(parseToolDescriptor({ ...descriptor(), execution }).execution).toEqual(expected);
});

it.each([
  false,
  0,
  '',
  'invalid',
  [],
  { args: null },
  { args: '--example' },
  { env: null },
  { env: [] },
  { env: false },
])('rejects malformed execution values rather than defaulting them: %j', (execution) => {
  expect(() => parseToolDescriptor({ ...descriptor(), execution })).toThrow(
    'Invalid binary tool arguments or environment bindings',
  );
});

it.each([
  { version: null },
  { version: 'latest' },
  { command: '../escape' },
  { command: 'con' },
  { name: '../escape' },
  { entry: '../escape' },
  { entry: '/bin/probe' },
  { entry: 'C:\\probe.exe' },
  { permissions: ['devnet-write'] },
  { execution: { args: ['${settings.privateKey}'], env: {} } },
  { execution: { args: ['${devnet.rpcUrl}'], env: {} } },
  { execution: { args: [], env: { NODE_OPTIONS: '--require bad' } } },
  { execution: { args: [], env: { HTTPS_PROXY: 'https://bad' } } },
  { platforms: { 'linux-x64': { url: 'http://insecure/a', sha256: '0'.repeat(64), format: 'raw', executable: 'a' } } },
])('rejects unsafe or unsupported descriptor fields %j', (override) => {
  expect(() => parseToolDescriptor({ ...descriptor(), ...override }, true)).toThrow();
});

it('installs a local directory, snapshots it, preserves storage on replacement, and removes managed files', async () => {
  const directory = writeToolDir();
  const first = await installPlugin(directory, new Set());
  expect(first.plugin.kind).toBe('binary');
  expect(first.source.kind).toBe('descriptor');
  // Local-descriptor install: the shim's repair hint must stay generic — the
  // directory path depends on the caller's working directory and must not be
  // embedded in generated shell source.
  const shimContent = fs.readFileSync(
    path.join(process.env.OFFCKB_PLUGIN_HOME!, 'bin', process.platform === 'win32' ? 'native-probe.cmd' : 'native-probe'),
    'utf8',
  );
  expect(shimContent).toContain('Reinstall the tool from its original source');
  expect(shimContent).not.toContain(directory);
  expect(fs.readFileSync(first.plugin.entry!)).toEqual(bytes);
  // The user's directory is referenced, never moved.
  expect(fs.existsSync(path.join(directory, 'bin', probeEntryName()))).toBe(true);
  const data = pluginStoragePaths(first.plugin.name).data;
  fs.mkdirSync(data, { recursive: true });
  fs.writeFileSync(path.join(data, 'keep'), 'saved');
  fs.writeFileSync(path.join(directory, 'offckb-tool.json'), 'managed copy is not read at runtime');
  expect(listPlugins(new Set())[0].state).toBe('available');
  const lease = acquirePlugin(first.plugin.command);
  writeToolDir({ ...descriptor(), version: '1.1.0' });
  await expect(installPlugin(directory, new Set(), { trust: true })).rejects.toThrow('running');
  lease.release();
  const second = await installPlugin(directory, new Set());
  // Replacement swaps the directory contents in place at the stable path;
  // the previous version and its managed files are gone.
  expect(second.plugin.directory).toBe(first.plugin.directory);
  expect(second.plugin.version).toBe('1.1.0');
  expect(fs.readdirSync(second.plugin.directory).some((name) => name.includes('.backup-'))).toBe(false);
  expect(fs.readFileSync(path.join(data, 'keep'), 'utf8')).toBe('saved');
  removePlugin(second.plugin.command);
  expect(fs.existsSync(second.plugin.directory)).toBe(false);
  expect(fs.readFileSync(path.join(data, 'keep'), 'utf8')).toBe('saved');
});

it('no longer installs remote or file descriptors; only local directories are binary sources', async () => {
  await expect(installPlugin('https://third-party.example/tool.json', new Set())).rejects.toThrow(
    'Unknown plugin source',
  );
  const file = path.join(root, 'tool.json');
  fs.writeFileSync(file, JSON.stringify(descriptor()));
  await expect(installPlugin(file, new Set())).rejects.toThrow('Unknown plugin source');
});

it('rejects scripts, missing grants, bad entries and conflicts before touching executable code', async () => {
  const directory = writeToolDir({ ...descriptor(), permissions: ['devnet-read'] });
  await expect(installPlugin(directory, new Set(), { allowScripts: true, trust: true })).rejects.toThrow('scripts');
  await expect(installPlugin(directory, new Set())).rejects.toThrow('--allow devnet-read');
  await expect(installPlugin(directory, new Set(['native-probe']), { allow: ['devnet-read'] })).rejects.toThrow(
    'conflicts',
  );
  // A directory without a readable offckb-tool.json is not a tool source.
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  await expect(installPlugin(empty, new Set())).rejects.toThrow();
  // An escaping entry is rejected before anything is copied.
  writeToolDir({ ...descriptor(), entry: '../escape' });
  await expect(installPlugin(directory, new Set())).rejects.toThrow();
});

it('keeps the prior installation when a replacement fails', async () => {
  const directory = writeToolDir();
  const first = await installPlugin(directory, new Set());
  // Break the entry (non-executable on POSIX): the replacement must fail
  // closed and leave the previous managed copy untouched.
  fs.chmodSync(path.join(directory, 'bin', probeEntryName()), 0o644);
  if (process.platform !== 'win32') await expect(installPlugin(directory, new Set())).rejects.toThrow();
  expect(fs.realpathSync(listPlugins(new Set())[0].directory)).toBe(first.plugin.directory);
  expect(fs.readFileSync(getNativeBinaryPath('native-probe')!)).toEqual(bytes);
});

it('bounds downloads, rejects HTTP/credentialed sources and HTTPS downgrades, and follows signed release redirects', async () => {
  const fetcher = mockDownload();
  await expect(downloadToolFile('http://tools.example/a', 100)).rejects.toThrow('HTTPS');
  await expect(downloadToolFile('https://user:secret@tools.example/a', 100)).rejects.toThrow('HTTPS');
  await expect(downloadToolFile('https://tools.example/a', 1)).rejects.toThrow('size limit');
  fetcher.mockResolvedValueOnce(
    new FetchResponse(null, { status: 302, headers: { location: 'http://tools.example/a' } }),
  );
  await expect(downloadToolFile('https://tools.example/a', 100)).rejects.toThrow('Unsafe');
  fetcher.mockResolvedValueOnce(
    new FetchResponse(null, { status: 302, headers: { location: 'https://assets.example/a?signature=example' } }),
  );
  expect(await downloadToolFile('https://tools.example/a', 100)).toEqual(bytes);
});

it('honors configured offckb proxy without proxy environment variables on initial and redirect hops', async () => {
  const savedEnv = new Map<string, string>();
  let proxyServer: http.Server | undefined;

  try {
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(http|https|all)_proxy$/i.test(key) && value !== undefined) {
        savedEnv.set(key, value);
        delete process.env[key];
      }
    }

    const connectTargets: string[] = [];
    proxyServer = http.createServer();
    proxyServer.on('connect', (req, socket) => {
      connectTargets.push(req.url ?? '');
      socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      socket.destroy();
    });

    await new Promise<void>((resolve) => proxyServer!.listen(0, '127.0.0.1', resolve));
    const address = proxyServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP proxy address');

    jest.spyOn(settingModule, 'readSettings').mockReturnValue({
      ...settingModule.defaultSettings,
      proxy: {
        protocol: 'http',
        host: '127.0.0.1',
        port: address.port,
      },
    });

    // End-to-end check: with no proxy env vars set, downloadToolFile routes through
    // the configured offckb proxy via CONNECT rather than connecting directly.
    await expect(downloadToolFile('https://tools.example/a', 100)).rejects.toThrow();
    expect(connectTargets).toEqual(['tools.example:443']);

    // Redirect hop check: mock hop 1 to redirect to a second HTTPS host, then let
    // hop 2 call the real Request.fetch so it also routes through the configured proxy.
    const realFetch = Request.fetch.bind(Request);
    const fetcher = jest.spyOn(Request, 'fetch').mockImplementationOnce(
      async () =>
        new FetchResponse(null, {
          status: 302,
          headers: { location: 'https://assets.example/a?signature=example' },
        }),
    );
    fetcher.mockImplementationOnce(realFetch);

    await expect(downloadToolFile('https://tools.example/a', 100)).rejects.toThrow();
    expect(connectTargets).toEqual(['tools.example:443', 'assets.example:443']);
  } finally {
    if (proxyServer?.listening) {
      await new Promise<void>((resolve) => proxyServer!.close(() => resolve()));
    }
    for (const [key, value] of savedEnv) {
      process.env[key] = value;
    }
  }
});

it('aborts the underlying hop signal on redirect, HTTP error, and size limit overflow', async () => {
  const signals: AbortSignal[] = [];
  const fetcher = jest.spyOn(Request, 'fetch').mockImplementation(async (_url, options) => {
    if (options?.signal) signals.push(options.signal as unknown as AbortSignal);
    return new FetchResponse(Readable.from([bytes]));
  });

  // 1. Redirect hop signal is aborted after reading Location; final hop completes cleanly.
  fetcher.mockImplementationOnce(async (_url, options) => {
    if (options?.signal) signals.push(options.signal as unknown as AbortSignal);
    return new FetchResponse(Readable.from([Buffer.from('redirect body')]), {
      status: 302,
      headers: { location: 'https://assets.example/a?signature=ok' },
    });
  });
  expect(await downloadToolFile('https://tools.example/a', 100)).toEqual(bytes);
  expect(signals).toHaveLength(2);
  expect(signals[0].aborted).toBe(true);
  expect(signals[1].aborted).toBe(false);

  // 2. Non-2xx response aborts the hop signal.
  signals.length = 0;
  fetcher.mockImplementationOnce(async (_url, options) => {
    if (options?.signal) signals.push(options.signal as unknown as AbortSignal);
    return new FetchResponse(Readable.from([Buffer.from('err')]), { status: 500 });
  });
  await expect(downloadToolFile('https://tools.example/a', 100)).rejects.toThrow('HTTP 500');
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(true);

  // 3. Size limit overflow aborts the hop signal.
  signals.length = 0;
  await expect(downloadToolFile('https://tools.example/a', 1)).rejects.toThrow('size limit');
  expect(signals).toHaveLength(1);
  expect(signals[0].aborted).toBe(true);
});

it('reports only destination host and allowlisted error code for catalog transport errors', async () => {
  const fetcher = mockDownload();
  fetcher.mockResolvedValueOnce(
    new FetchResponse(null, {
      status: 302,
      headers: { location: 'https://assets.example/release.tar.gz?signature=top-secret-token' },
    }),
  );
  const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
  fetcher.mockRejectedValueOnce(
    Object.assign(
      new Error(
        'fetch error! request to https://assets.example/release.tar.gz?signature=top-secret-token failed, reason: socket hang up',
      ),
      { cause },
    ),
  );

  await expect(downloadToolFile('https://tools.example/a', 100)).rejects.toThrow(
    /^Tool download failed for assets\.example \(ECONNRESET\)$/,
  );

  fetcher.mockRejectedValueOnce(new Error('raw transport detail with ECONNRESET and signature=leaked-value'));
  await expect(downloadToolFile('https://tools.example/a', 100)).rejects.toThrow(
    /^Tool download failed for tools\.example$/,
  );
});

it('closes pending proxy CONNECT socket immediately when download deadline expires', async () => {
  const savedEnv = new Map<string, string>();
  let proxyServer: http.Server | undefined;

  try {
    for (const [key, value] of Object.entries(process.env)) {
      if (/^(http|https|all)_proxy$/i.test(key) && value !== undefined) {
        savedEnv.set(key, value);
        delete process.env[key];
      }
    }

    let socketClosed!: () => void;
    const serverSocketClosed = new Promise<void>((resolve) => {
      socketClosed = resolve;
    });

    proxyServer = http.createServer();
    proxyServer.on('connect', (_req, socket) => {
      // Intentionally stall CONNECT handshake without replying; deadline must close socket.
      socket.once('end', () => {
        socket.destroy();
        socketClosed();
      });
      socket.once('close', socketClosed);
      socket.resume();
    });

    await new Promise<void>((resolve) => proxyServer!.listen(0, '127.0.0.1', resolve));
    const address = proxyServer.address();
    if (!address || typeof address === 'string') throw new Error('Expected TCP proxy address');

    jest.spyOn(settingModule, 'readSettings').mockReturnValue({
      ...settingModule.defaultSettings,
      proxy: {
        protocol: 'http',
        host: '127.0.0.1',
        port: address.port,
      },
    });

    await expect(downloadToolFile('https://tools.example/a', 100, 150)).rejects.toThrow(
      /^Tool download failed for tools\.example \(ABORT_ERR\)$/,
    );
    await serverSocketClosed;
  } finally {
    if (proxyServer?.listening) {
      await new Promise<void>((resolve) => proxyServer!.close(() => resolve()));
    }
    for (const [key, value] of savedEnv) {
      process.env[key] = value;
    }
  }
});

it('routes catalog archive downloads through Request.transport with exact local bytes and zero external fetches', async () => {
  const zip = new AdmZip();
  const member = `bin/${probeEntryName()}`;
  zip.addFile(member, bytes);
  zip.getEntry(member)!.header.attr = (0o100755 << 16) >>> 0;
  const archive = zip.toBuffer();
  const archiveUrl = 'https://tools.example/native-transport-probe.zip';
  const requestedUrls: string[] = [];
  Request.transport = async (url) => {
    requestedUrls.push(url);
    if (url !== archiveUrl) throw new Error(`Unexpected outbound request: ${url}`);
    return new FetchResponse(Readable.from([archive]), { status: 200 });
  };

  const asset = {
    url: archiveUrl,
    sha256: sha256(archive),
    format: 'zip' as const,
    executable: member,
  };
  const platformKey = `${process.platform}-${process.arch}`;
  const tool = {
    name: 'native-transport-probe',
    command: 'native-transport-probe',
    description: 'Transport probe',
    version: '1.0.0',
    platforms: { [platformKey]: asset },
  };
  const options = { requested: tool.name, sourceKind: 'catalog' as const, reserved: new Set<string>() };

  const installed = await installNativeTool(tool, 'latest', options);
  expect(installed.alreadyInstalled).toBe(false);
  expect(requestedUrls).toEqual([archiveUrl]);
  expect(fs.readFileSync(getNativeBinaryPath(tool.command)!)).toEqual(bytes);

  // Same-version reinstall is offline and must not invoke the transport again.
  const again = await installNativeTool(tool, 'latest', options);
  expect(again.alreadyInstalled).toBe(true);
  expect(requestedUrls).toEqual([archiveUrl]);

  // Non-pinned bytes come from the transport with no network fallback and fail SHA-256 verification.
  const tamperedUrl = 'https://tools.example/native-transport-probe-tampered.zip';
  Request.transport = async (url) => {
    requestedUrls.push(url);
    return new FetchResponse(Readable.from([Buffer.from('tampered local archive')]), { status: 200 });
  };
  await expect(
    installNativeTool(
      { ...tool, version: '1.0.1', platforms: { [platformKey]: { ...asset, url: tamperedUrl } } },
      'latest',
      options,
    ),
  ).rejects.toThrow('Binary tool SHA-256 mismatch');
  expect(requestedUrls).toEqual([archiveUrl, tamperedUrl]);
});

it('extracts only the exact declared regular ZIP file and rejects symlinks or missing entries', async () => {
  const zip = new AdmZip();
  zip.addFile('release/probe', bytes);
  zip.addFile('../escape', Buffer.from('ignored, never extracted'));
  const asset = { url: 'https://tools.example/a', sha256: '', format: 'zip' as const, executable: 'release/probe' };
  expect(await extractToolBinary(zip.toBuffer(), asset)).toEqual(bytes);
  expect(fs.existsSync(path.join(root, 'escape'))).toBe(false);
  await expect(extractToolBinary(zip.toBuffer(), { ...asset, executable: 'absent' })).rejects.toThrow('regular');
  zip.getEntry('release/probe')!.header.attr = (0o120777 << 16) >>> 0;
  await expect(extractToolBinary(zip.toBuffer(), asset)).rejects.toThrow('regular');
});

it('extracts a regular tar.gz member without writing archive paths and rejects links', async () => {
  fs.writeFileSync(path.join(root, 'probe'), bytes);
  const archive = path.join(root, 'archive.tar.gz');
  await tar.c({ cwd: root, file: archive, gzip: true }, ['probe']);
  const asset = { url: 'https://tools.example/a', sha256: '', format: 'tar.gz' as const, executable: 'probe' };
  expect(await extractToolBinary(fs.readFileSync(archive), asset)).toEqual(bytes);
  if (process.platform !== 'win32') {
    fs.symlinkSync('probe', path.join(root, 'link'));
    await tar.c({ cwd: root, file: archive, gzip: true }, ['link']);
    await expect(extractToolBinary(fs.readFileSync(archive), { ...asset, executable: 'link' })).rejects.toThrow(
      'regular',
    );
  }
});

it('links native entries without executing metadata and rejects escaping executable symlinks', () => {
  fs.writeFileSync(path.join(root, 'offckb-tool.json'), JSON.stringify({ ...descriptor(), entry: 'probe' }));
  fs.writeFileSync(path.join(root, 'probe'), bytes, { mode: 0o755 });
  if (process.platform === 'win32') return;
  expect(readPluginManifest(root)).toMatchObject({ kind: 'binary', command: 'native-probe' });
  fs.unlinkSync(path.join(root, 'probe'));
  fs.symlinkSync('/bin/echo', path.join(root, 'probe'));
  expect(() => readPluginManifest(root)).toThrow('inside');
});

it('refuses sandbox preparation for binary tools; they always run natively', async () => {
  const entry = process.platform === 'win32' ? 'node.exe' : 'node';
  fs.copyFileSync(process.execPath, path.join(root, entry));
  fs.writeFileSync(
    path.join(root, 'offckb-tool.json'),
    JSON.stringify({ ...descriptor(), entry, permissions: [] }),
  );
  const plugin = readPluginManifest(root);
  await expect(preparePluginExecution(plugin, undefined, [], ['--help'], 0, 'sandbox')).rejects.toThrow(
    'cannot run in the sandbox',
  );
});

it('executes a real native entry directly with literal argv, isolated storage binding and offline help', async () => {
  const entry = process.platform === 'win32' ? 'node.exe' : 'node';
  fs.copyFileSync(process.execPath, path.join(root, entry));
  fs.chmodSync(path.join(root, entry), 0o755);
  fs.writeFileSync(
    path.join(root, 'offckb-tool.json'),
    JSON.stringify({
      ...descriptor(),
      entry,
      execution: {
        args: [
          '-e',
          'console.log(JSON.stringify({args:process.argv.slice(1),home:process.env.TOOL_HOME}))',
          '--',
          '${plugin.dataPath}',
          '$(never executed)',
        ],
        env: { TOOL_HOME: '${plugin.dataPath}' },
      },
    }),
  );
  const plugin = readPluginManifest(root);
  const execution = await preparePluginExecution(plugin, undefined, [], ['a b', '--', '$literal'], 0, 'trusted');
  try {
    expect(execution.command).toBe(plugin.entry);
    expect(execution.env.TOOL_HOME).toBe(execution.args[3]);
    const result = spawnSync(execution.command, execution.args, { env: execution.env, encoding: 'utf8' });
    expect(result.status).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      args: [execution.env.TOOL_HOME, '$(never executed)', 'a b', '--', '$literal'],
      home: execution.env.TOOL_HOME,
    });
  } finally {
    execution.dispose();
  }
  const help = await preparePluginExecution(plugin, undefined, [], ['--help'], 0, 'trusted');
  try {
    expect(help.args).toEqual(['--help']);
  } finally {
    help.dispose();
  }
  plugin.permissions = ['devnet-read'];
  plugin.execution!.env.TOOL_RPC = '${devnet.rpcUrl}';
  const rpcHelp = await preparePluginExecution(plugin, undefined, [], ['--help'], 0, 'trusted');
  try {
    expect(rpcHelp.env.TOOL_RPC).toBe('');
  } finally {
    rpcHelp.dispose();
  }
});
