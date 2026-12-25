// Exercise native entries through the production bundle. No public service or user configuration is needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('../', import.meta.url));
const cli = path.join(project, 'build/index.js');
const HARNESS_FAILURE_EXIT = 90;
const archiveIndex = process.argv.indexOf('--ckb-cli-archive');
const archiveArg = archiveIndex === -1 ? undefined : process.argv[archiveIndex + 1];
const archive = archiveArg ? path.resolve(archiveArg) : undefined;
const realCkbCli = archiveIndex !== -1 || process.argv.includes('--ckb-cli');
if (archiveIndex !== -1 && !archive) {
  throw new Error('--ckb-cli-archive requires a path to a local archive file');
}
const ckbCliAsset = archive
  ? JSON.parse(fs.readFileSync(path.join(project, 'tools/ckb-cli.json'), 'utf8')).platforms[
      `${process.platform}-${process.arch}`
    ]
  : undefined;
if (archive && (!ckbCliAsset || !fs.existsSync(archive) || !fs.statSync(archive).isFile())) {
  throw new Error(
    `--ckb-cli-archive needs a local archive file and a ckb-cli asset for ${process.platform}-${process.arch}`,
  );
}
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'offckb binary smoke ')));
const env = {
  ...process.env,
  OFFCKB_PLUGIN_HOME: path.join(root, 'plugins'),
  XDG_CONFIG_HOME: path.join(root, 'config'),
  XDG_DATA_HOME: path.join(root, 'data'),
  XDG_CACHE_HOME: path.join(root, 'cache'),
  APPDATA: path.join(root, 'appdata'),
  LOCALAPPDATA: path.join(root, 'localappdata'),
  OFFCKB_TEST_SECRET: 'must-not-inherit',
};
const archiveTransport = archive
  ? `const {Readable}=require('stream'),{Response}=require('node-fetch');` +
    `const bundle=require(${JSON.stringify(cli)});` +
    `const archiveBytes=fs.readFileSync(${JSON.stringify(archive)});` +
    `let archiveDownloads=0;` +
    `bundle.Request.transport=async(url)=>{` +
    `if(url!==${JSON.stringify(ckbCliAsset.url)})throw new Error('Unexpected outbound tool download: '+url);` +
    `archiveDownloads++;return new Response(Readable.from(archiveBytes),{status:200});};` +
    `const realFetch=global.fetch;` +
    `global.fetch=(input,options)=>{const target=typeof input==='string'?input:input instanceof URL?input.href:input.url;` +
    `if(!target.startsWith('http://127.0.0.1:'))throw new Error('Unexpected external fetch: '+target);` +
    `return realFetch(input,options);};`
  : '';
const worker =
  `require('os').homedir=()=>${JSON.stringify(root)};` +
  `const fs=require('fs');` +
  archiveTransport +
  `process.argv=[process.execPath,${JSON.stringify(cli)},...process.argv.slice(1)];` +
  (archive
    ? `require(${JSON.stringify(cli)}).runCli(process.argv).then(()=>{` +
      `const expected=Number(process.env.OFFCKB_SMOKE_EXPECT_DOWNLOADS||0);` +
      `if(archiveDownloads!==expected){` +
      `fs.writeSync(2,'Harness download-count assertion failed: expected '+expected+', observed '+archiveDownloads+'\\n');` +
      `process.exit(${HARNESS_FAILURE_EXIT});}}` +
      `,error=>{console.error(error);process.exitCode=1;});`
    : `require(${JSON.stringify(cli)}).runCli(process.argv);`);
async function invoke(args, expected = 0, expectedDownloads = 0) {
  const child = spawn(process.execPath, ['-e', worker, '--', ...args], {
    cwd: project,
    env: { ...env, OFFCKB_SMOKE_EXPECT_DOWNLOADS: String(expectedDownloads) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '',
    stderr = '';
  child.stdout.on('data', (value) => {
    stdout += value;
  });
  child.stderr.on('data', (value) => {
    stderr += value;
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), 30000);
  try {
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    if (code === HARNESS_FAILURE_EXIT) {
      throw new Error(`Smoke harness assertion failed (exit ${HARNESS_FAILURE_EXIT}):\n${stderr}`);
    }
    assert.equal(code, expected, stderr + '\n' + stdout + '\nUpstream methods: ' + JSON.stringify(calls));
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}
const calls = [];
const upstream = http.createServer(async (req, res) => {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const call = JSON.parse(raw);
  calls.push(call.method);
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ jsonrpc: '2.0', id: call.id, result: '0x2a' }));
});
try {
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  const config =
    process.platform === 'darwin'
      ? path.join(root, 'Library/Preferences/offckb-nodejs/settings.json')
      : process.platform === 'win32'
        ? path.join(env.APPDATA, 'offckb-nodejs/Config/settings.json')
        : path.join(env.XDG_CONFIG_HOME, 'offckb-nodejs/settings.json');
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.writeFileSync(config, JSON.stringify({ devnet: { rpcUrl: `http://127.0.0.1:${upstream.address().port}` } }));
  if (realCkbCli) {
    await invoke(['plugin', 'install', 'ckb-cli', '--allow', 'devnet-read'], 0, archive ? 1 : 0);
    assert.match((await invoke(['ckb-cli', '--help'])).stdout, /ckb-cli 2\.0\.0/i);
    const result = await invoke(['ckb-cli', '--local-only', '--output-format', 'json', 'rpc', 'get_tip_block_number']);
    assert.equal(JSON.parse(result.stdout), 42);
    assert.ok(calls.includes('get_tip_block_number'));
    // Read broker stays read-only even when trusted execution was chosen.
    const denied = await invoke(['ckb-cli', '--local-only', 'rpc', 'clear_banned_addresses'], 1);
    assert.match(denied.stderr, /http error|403/i);
    assert.ok(!calls.includes('clear_banned_addresses'));
    await invoke(['plugin', 'remove', 'ckb-cli']);
    console.log(
      'PASS: pinned official ckb-cli install/help/read RPC/write denial/remove (trusted)',
    );
  } else {
    const directory = path.join(root, 'native probe');
    fs.mkdirSync(directory);
    const entry = process.platform === 'win32' ? 'node.exe' : 'node';
    fs.copyFileSync(process.execPath, path.join(directory, entry));
    fs.chmodSync(path.join(directory, entry), 0o755);
    const secret = path.join(root, 'secret');
    fs.writeFileSync(secret, 'host-canary');
    const code = `const fs=require('fs');const c=JSON.parse(fs.readFileSync(process.env.OFFCKB_PLUGIN_CONTEXT));
      (async()=>{const call=method=>fetch(process.env.TOOL_RPC,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params:[]})});
      const read=await call('get_tip_block_number');const write=await call('send_transaction');
      let denied=false;try{fs.readFileSync(${JSON.stringify(secret)})}catch{denied=true}
      fs.writeFileSync(process.env.TOOL_HOME+'/saved','persistent');
      console.log(JSON.stringify({args:process.argv.slice(2),read:await read.json(),write:write.status,
        secretFiltered:!process.env.OFFCKB_TEST_SECRET,denied,home:process.env.TOOL_HOME===c.plugin.dataPath}));})();`;
    fs.writeFileSync(path.join(directory, 'probe.cjs'), code);
    fs.writeFileSync(
      path.join(directory, 'offckb-tool.json'),
      JSON.stringify({
        apiVersion: 1,
        name: 'native-probe',
        version: '1.0.0',
        command: 'native-probe',
        entry,
        description: 'Native probe',
        permissions: ['devnet-read'],
        execution: {
          args: [path.join(directory, 'probe.cjs')],
          env: { TOOL_HOME: '${plugin.dataPath}', TOOL_RPC: '${devnet.rpcUrl}' },
        },
      }),
    );
    await invoke(['plugin', 'install', directory, '--allow', 'devnet-read']);
    assert.match((await invoke(['native-probe', '--help'])).stdout, /Usage:/i);
    const result = JSON.parse((await invoke(['native-probe', 'a b', '--', '$literal'])).stdout);
    assert.deepEqual(result.args, ['a b', '--', '$literal']);
    assert.equal(result.read.result, '0x2a');
    assert.equal(result.write, 403);
    assert.equal(result.secretFiltered, true);
    assert.equal(result.home, true);
    // Managed binary tools always run natively with the user's permissions;
    // OS-sandbox isolation is a JavaScript-plugin concept (sandbox smoke).
    assert.equal(result.denied, false);
    await invoke(['plugin', 'remove', 'native-probe']);
    console.log('PASS: production native argv/context/storage/RPC/permissions (trusted)');
    if (process.platform !== 'win32') {
      fs.writeFileSync(
        path.join(directory, 'probe.cjs'),
        `const fs=require('fs');if(!process.stdin.isTTY||!process.stdout.isTTY)process.exit(2);process.stdin.setRawMode(true);process.stdin.setRawMode(false);console.log('NATIVE_TTY_OK');`,
      );
      await invoke(['plugin', 'install', directory, '--allow', 'devnet-read']);
      const python = `import os,pty,subprocess,select,time,sys\nm,s=pty.openpty()\np=subprocess.Popen(sys.argv[1:],stdin=s,stdout=s,stderr=s)\nos.close(s)\ndata=b''\nend=time.time()+25\nwhile time.time()<end:\n if select.select([m],[],[],0.1)[0]:\n  try: data+=os.read(m,65536)\n  except OSError: break\n if p.poll() is not None: break\nif p.poll() is None: p.kill()\np.wait()\nos.close(m)\nsys.stdout.buffer.write(data)\nsys.exit(0 if p.returncode==0 and b'NATIVE_TTY_OK' in data else 1)`;
      const child = spawn('python3', ['-c', python, process.execPath, '-e', worker, '--', 'native-probe'], { env });
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      child.stderr.on('data', (chunk) => {
        output += chunk;
      });
      const code = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', resolve);
      });
      assert.equal(code, 0, output);
      await invoke(['plugin', 'remove', 'native-probe']);
      console.log('PASS: real PTY inherited by native entry; raw-mode ioctl (trusted)');
    }
  }
} finally {
  upstream.closeAllConnections();
  await new Promise((resolve) => upstream.close(resolve));
  fs.rmSync(root, { recursive: true, force: true });
}
