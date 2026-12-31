// A disposable pure Devnet. The inputs are a local CKB binary and the catalog's
// unmodified ckb-cli release archive. No user node, account store or public RPC.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as transform } from '@ckb-ccc/core/advanced';

const repo = fileURLToPath(new URL('../', import.meta.url));
const [nodeFile, archiveFile, legacyCli] = process.argv.slice(2);
if (!nodeFile || !archiveFile)
  throw Error(
    'Usage: node scripts/contract-prepare-smoke.mjs <ckb executable> <ckb-cli archive> [v0.5.1 build/index.js]',
  );
const binary = fs.realpathSync(nodeFile),
  archive = fs.realpathSync(archiveFile);
const cli = path.join(repo, 'build/index.js');
const read = (file) => fs.readFileSync(file, 'utf8');
const json = (file) => JSON.parse(read(file));
const asset = json(path.join(repo, 'tools/ckb-cli.json')).platforms[process.platform + '-' + process.arch];
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'offckb contract smoke ')));
const project = path.join(root, 'project'),
  chain = path.join(root, 'devnet');
const env = {
  HOME: root,
  USERPROFILE: root,
  PATH: process.env.PATH,
  CI: '1',
  OFFCKB_PLUGIN_HOME: path.join(root, 'plugins'),
  XDG_CONFIG_HOME: root,
  XDG_CACHE_HOME: root,
  XDG_DATA_HOME: root,
  APPDATA: root,
  LOCALAPPDATA: root,
  ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
};
const children = [];
const loopback = '127.0.0.1';
async function port() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, loopback, resolve));
  const value = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return value;
}
async function waitFor(check) {
  for (let i = 0; i < 100; i++) {
    if (children.some((child) => child.exitCode !== null)) throw Error('Temporary CKB process exited early');
    if (await check()) return;
    await delay(200);
  }
  throw Error('Timed out awaiting local CKB');
}
function start(mode) {
  const child = spawn(binary, [mode, '-C', chain], { env, stdio: ['ignore', 'ignore', 'inherit'] });
  children.push(child);
}
const worker = `
 const requireRepo = require('node:module').createRequire(${JSON.stringify(path.join(repo, 'package.json'))});
 // Simulate process death after the node receives the request but before a
 // response can be recorded. The transaction must remain recoverable by hash.
 if(process.env.CUT_AFTER_SUBMIT){
   const http=require('node:http'),original=http.request;
   http.request=function(...args){
     const req=original.apply(this,args),write=req.write;
     req.write=function(body,...rest){
       if(typeof body==='string'&&body.includes('"method":"send_transaction"'))
         req.prependOnceListener('response',()=>process.exit(87));
       return write.call(this,body,...rest);
     };
     return req;
   };
 }
 if(process.env.FAIL_LOCK_RELEASE){
   const fs=require('node:fs'),unlink=fs.unlinkSync;
   fs.unlinkSync=function(file){
     if(String(file).endsWith('.offckb-deploy.lock')) throw Error('simulated lock failure');
     return unlink(file);
   };
 }
 const bundle = require(${JSON.stringify(cli)});
 bundle.Request.transport = async url => {
  if (url !== ${JSON.stringify(asset.url)}) throw Error('Unexpected download');
  const { Response } = requireRepo('node-fetch');
  return new Response(require('node:fs').createReadStream(${JSON.stringify(archive)}),{ status:200 });
 };
 bundle.runCli([process.execPath,${JSON.stringify(cli)},...process.argv.slice(1)]);
`;
async function invoke(...args) {
  return (
    await promisify(execFile)(process.execPath, ['-e', worker, '--', ...args], {
      env,
      cwd: project,
      timeout: 60000,
      maxBuffer: 8 * 1024 * 1024,
    })
  ).stdout;
}
async function prepare(...args) {
  const { ok, command, plan } = JSON.parse(await invoke('--json', 'contract', 'prepare', ...args));
  assert.equal(ok, true);
  assert.equal(command, 'contract.prepare');
  return plan;
}
try {
  const [rpcPort, p2p, tcp] = await Promise.all([port(), port(), port()]);
  const url = 'http://127.0.0.1:' + rpcPort;
  async function rpc(method, params = []) {
    const response = await fetch(url, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    });
    const { result, error } = await response.json();
    if (error) throw Error(JSON.stringify(error));
    return result;
  }
  // Test-only signer. Rebuild the v2.0.0 input file from the exported plan
  // and node data. No temporary file from prepare is needed for this check.
  async function signAndCheck(plan) {
    const used_input_txs = {};
    for (const input of plan.transaction.inputs) {
      const hash = input.previous_output.tx_hash;
      const { hash: actual, ...previous } = (await rpc('get_transaction', [hash])).transaction;
      assert.equal(actual, hash);
      used_input_txs[hash] = previous;
    }
    const infoFile = path.join(project, 'sign.json'),
      keyFile = path.join(project, 'test.key');
    const account = json(path.join(repo, 'account/account.json')).find(
      (a) => a.lockScript.args === plan.controlLock.args,
    );
    fs.writeFileSync(keyFile, account.privkey.replace(/^0x/, ''), { mode: 0o600 });
    fs.writeFileSync(
      infoFile,
      JSON.stringify({
        deployment: { lock: plan.controlLock, cells: [] },
        last_recipe: null,
        new_recipe: { cell_recipes: [], dep_group_recipes: [] },
        used_input_txs,
        cell_tx: plan.transaction,
        cell_tx_signatures: {},
        cell_changes: [],
        dep_group_tx: null,
        dep_group_tx_signatures: {},
        dep_group_changes: [],
      }),
    );
    await invoke(
      'ckb-cli',
      '--local-only',
      '--output-format',
      'json',
      'deploy',
      'sign-txs',
      '--info-file',
      infoFile,
      '--add-signatures',
      '--privkey-path',
      keyFile,
    );
    const signed = json(infoFile);
    const tx = transform.transactionTo(signed.cell_tx);
    assert.equal(tx.hash(), plan.txHash);
    assert.deepEqual(tx.witnesses, plan.transaction.witnesses);
    const signatures = Object.values(signed.cell_tx_signatures).flat();
    assert.equal(signatures.length, 1);
    assert.match(signatures[0], /^0x[0-9a-f]{130}$/);
    const witness = ccc.WitnessArgs.fromBytes(tx.witnesses[0]);
    witness.lock = signatures[0];
    tx.witnesses[0] = ccc.hexFrom(witness.toBytes());
    const transaction = transform.transactionFrom(tx);
    assert(BigInt((await rpc('dry_run_transaction', [transaction])).cycles) > 0);
    return transaction;
  }
  fs.mkdirSync(project);
  fs.cpSync(path.join(repo, 'ckb/devnet'), chain, {
    recursive: true,
    filter: (file) => path.basename(file) !== 'data',
  });
  function edit(name, from, to) {
    const file = path.join(chain, name),
      prior = read(file);
    assert(prior.includes(from));
    fs.writeFileSync(file, prior.replace(from, to));
  }
  edit('ckb.toml', '0.0.0.0/tcp/8115', loopback + '/tcp/' + p2p);
  edit('ckb.toml', '127.0.0.1:8114', loopback + ':' + rpcPort);
  edit('ckb.toml', '127.0.0.1:18114', loopback + ':' + tcp);
  edit('ckb.toml', 'discovery_local_address = true', 'discovery_local_address = false');
  edit('ckb-miner.toml', 'http://ckb:8114', url);
  edit('ckb-miner.toml', 'value = 5000', 'value = 300');
  edit('ckb-miner.toml', 'poll_interval = 1000', 'poll_interval = 200');
  const config = path.join(
    root,
    process.platform === 'darwin'
      ? 'Library/Preferences/offckb-nodejs'
      : process.platform === 'win32'
        ? 'offckb-nodejs/Config'
        : 'offckb-nodejs',
    'settings.json',
  );
  fs.mkdirSync(path.dirname(config), { recursive: true });
  fs.mkdirSync(path.join(root, 'bins', 'local'), { recursive: true });
  fs.copyFileSync(binary, path.join(root, 'bins', 'local', process.platform === 'win32' ? 'ckb.exe' : 'ckb'));
  fs.writeFileSync(
    config,
    JSON.stringify({
      bins: { rootFolder: path.join(root, 'bins'), defaultCKBVersion: 'local' },
      devnet: { rpcUrl: url, rpcProxyPort: rpcPort, configPath: chain, dataPath: path.join(chain, 'data') },
    }),
  );
  await invoke('plugin', 'install', 'ckb-cli', '--allow', 'devnet-read');
  start('run');
  await waitFor(async () => (await rpc('get_blockchain_info').catch(() => null))?.chain === 'ckb_dev');
  assert.equal((await rpc('get_consensus')).permanent_difficulty_in_dummy, true);
  start('miner');
  await waitFor(async () => Number(await rpc('get_tip_block_number')) >= 2);
  const file = 'my counter',
    target = path.join(project, file);
  fs.copyFileSync(path.join(chain, 'specs', 'always_success'), target);
  await assert.rejects(prepare('deploy', file, '--network', 'mainnet'), /--from/);
  fs.writeFileSync(path.join(chain, 'fork.json'), '{');
  await assert.rejects(prepare('deploy', file), /non-fork/);
  fs.unlinkSync(path.join(chain, 'fork.json'));
  fs.writeFileSync(path.join(project, 'template.bc'), Buffer.from('bytecode sample'));
  const bytecode = await prepare('deploy', 'template.bc');
  assert.equal(bytecode.name, 'template.bc');
  assert.equal(bytecode.artifact.file, 'template.bc');
  const plain = await prepare('deploy', file);
  assert.equal(plain.typeId, null);
  const first = await prepare('deploy', file, '--type-id', '--plan', 'first.json');
  assert.deepEqual(first, json(path.join(project, 'first.json')));
  assert.equal(first.status, 'prepared');
  assert(!fs.existsSync(path.join(project, 'deployment')));
  assert.equal((await rpc('get_transaction', [first.txHash]))?.transaction ?? null, null);
  assert(!JSON.stringify(first).includes(root));
  await assert.rejects(prepare('deploy', file, '--plan', 'first.json'), /overwrite/);
  await signAndCheck(first);
  console.log('PASS plain and Type ID preparation, no submission or deployment records');
  const deployed = await invoke('deploy', '--network', 'devnet', '--type-id', '--target', file, '--yes');
  const recordPath = path.join(project, 'deployment', 'scripts.json');
  const old = json(recordPath).devnet[file];
  assert(deployed.includes('Type ID: ' + old.codeHash));
  assert(deployed.includes(`scripts.devnet[${JSON.stringify(file)}]`));
  const same = await prepare('upgrade', file);
  assert.equal(same.status, 'unchanged');
  assert.equal(same.transaction, null);
  fs.copyFileSync(path.join(chain, 'specs', 'sudt'), target);
  const upgrade = await prepare('upgrade', file);
  assert.equal(upgrade.typeId, old.codeHash);
  assert.equal(upgrade.previous.outPoint.tx_hash, old.cellDeps[0].cellDep.outPoint.txHash);
  assert.deepEqual(upgrade.controlLock, first.controlLock);
  assert.equal(upgrade.artifact.dataHash, ccc.hashCkb(fs.readFileSync(target)));
  const history = path.join(project, 'deployment', 'devnet', file, 'migrations');
  const legacy = json(
    path.join(
      history,
      fs.readdirSync(history).find((name) => name.endsWith('.json')),
    ),
  );
  delete legacy.cell_recipes[0].min_cell_capacity;
  delete legacy.cell_recipes[0].cell_capacity;
  fs.writeFileSync(path.join(project, 'legacy.json'), JSON.stringify(legacy));
  fs.copyFileSync(target, path.join(project, 'renamed'));
  const renamed = await prepare('upgrade', 'renamed', '--migration', 'legacy.json');
  assert.equal(renamed.name, file);
  assert.equal(renamed.typeId, upgrade.typeId);
  assert.equal(renamed.artifact.file, 'renamed');
  await assert.rejects(prepare('upgrade', file, '--plan', path.join(history, 'plan.json')), /separate/);
  assert.deepEqual(json(recordPath).devnet[file], old);
  assert.equal((await rpc('get_transaction', [upgrade.txHash]))?.transaction ?? null, null);
  console.log('PASS unchanged code and upgrade from legacy deployment, preserved lock and Type ID');
  const signed = await signAndCheck(upgrade);
  assert.equal(await rpc('send_transaction', [signed]), upgrade.txHash);
  await waitFor(async () => (await rpc('get_transaction', [upgrade.txHash]))?.tx_status.status === 'committed');
  const { cell } = await rpc('get_live_cell', [{ tx_hash: upgrade.txHash, index: '0x0' }, true]);
  assert.deepEqual(cell.output.lock, upgrade.controlLock);
  assert.equal(transform.scriptTo(cell.output.type).hash(), upgrade.typeId);
  assert.equal(cell.data.hash, upgrade.artifact.dataHash);
  await assert.rejects(prepare('upgrade', file), /not live/);
  assert.deepEqual(json(recordPath).devnet[file], old);
  const contract = async (...args) => JSON.parse(await invoke('--json', 'contract', ...args));
  await assert.rejects(
    contract('deploy', file, '--network', 'testnet', '--yes', '--privkey-file', 'test.key'),
    /dedicated Testnet key/,
  );
  await assert.rejects(contract('deploy', file, '--network', 'mainnet', '--yes'), /invalid|choices|allowed/i);
  const status = await contract('status');
  assert.equal(status.records[0].reason, 'cell_spent');
  assert(!json(recordPath).devnet[file]);
  const successor = await contract('import', file, '--out-point', upgrade.txHash + ':0');
  assert.equal(successor.records[0].usable, true);
  assert.equal(json(recordPath).devnet[file].cellDeps[0].cellDep.outPoint.txHash, upgrade.txHash);
  assert.equal((await contract('history', file)).records[0].versions.length, 2);
  const folder = path.join(project, 'managed');
  const options = ['--output', folder];
  await contract('import', 'counter', '--out-point', upgrade.txHash + ':0', '--artifact', file, ...options);
  fs.copyFileSync(path.join(chain, 'specs', 'always_success'), target);
  const changed = await prepare('upgrade', 'counter', '--plan', 'upgrade.json', ...options);
  assert.equal(changed.typeId, old.codeHash);
  const planArgs = ['--plan', 'upgrade.json'];
  const signedArgs = [...planArgs, '--signed', 'signature.json', '--approve', changed.approvalDigest];
  const review = await contract('review', ...planArgs);
  assert.equal(review.plan.approvalDigest, changed.approvalDigest);
  await assert.rejects(
    contract('sign', ...planArgs, '--signed', 'wrong.json', '--approve', 'wrong', '--privkey-file', 'test.key'),
    /digest/,
  );
  await assert.rejects(contract('sign', ...signedArgs, '--privkey-file', 'test.key', '--yes'), /unknown option/);
  await contract('sign', ...signedArgs, '--privkey-file', 'test.key');
  assert.equal((await rpc('get_transaction', [changed.txHash]))?.transaction ?? null, null);
  env.CUT_AFTER_SUBMIT = 'yes';
  await assert.rejects(contract('submit', ...signedArgs, ...options), (e) => e.code === 87);
  delete env.CUT_AFTER_SUBMIT;
  const managedScripts = path.join(folder, 'scripts.json');
  assert(!json(managedScripts).devnet.counter);
  assert.equal(json(path.join(folder, 'deployments-status.json')).contracts[0].reason, 'upgrade_pending');
  await waitFor(async () => (await rpc('get_transaction', [changed.txHash]))?.tx_status.status === 'committed');
  const recovered = await contract('status', ...options);
  assert.equal(recovered.records[0].txHash, changed.txHash);
  assert.equal(recovered.records[0].usable, true);
  const alreadyConfirmed = await contract('retry', 'counter', '--approve', changed.approvalDigest, ...options);
  assert.equal(alreadyConfirmed.records[0].status, 'confirmed');
  assert.equal(alreadyConfirmed.records[0].txHash, changed.txHash);
  assert.equal(json(managedScripts).devnet.counter.codeHash, changed.typeId);
  assert.equal(json(managedScripts).devnet.counter.cellDeps[0].cellDep.outPoint.txHash, changed.txHash);
  assert.equal((await contract('history', 'counter', ...options)).records[0].versions.length, 2);
  await assert.rejects(contract('submit', ...signedArgs, ...options), /current deployment/);
  console.log('PASS import, review, detached signing, pre-invalidation and recovery after process death');
  const simple = await contract('deploy', 'template.bc', '--id', 'widget', '--type-id', ...options);
  assert.equal(simple.releases[0].status, 'confirmed');
  fs.writeFileSync(path.join(project, 'template.bc'), 'template v2');
  await assert.rejects(invoke('deploy', '--target', 'template.bc', '--yes', ...options), /requires --type-id/);
  const next = JSON.parse(
    await invoke('--json', 'deploy', '--target', 'template.bc', '--type-id', '--yes', ...options),
  );
  assert.equal(next.counts.deployed, 1);
  assert.equal(next.releases[0].id, 'widget');
  env.FAIL_LOCK_RELEASE = 'yes';
  await assert.rejects(
    invoke('--json', 'deploy', '--target', 'template.bc', '--type-id', '--yes', ...options),
    (error) => {
      const result = JSON.parse(error.stderr.trim().split('\n').at(-1));
      assert.equal(result.ok, false);
      assert.equal(result.details.counts.unchanged, 1);
      assert.equal(result.details.releases[0].txHash, next.releases[0].txHash);
      assert.match(result.details.cleanupErrors[0], /simulated lock failure/);
      return error.code === 1;
    },
  );
  delete env.FAIL_LOCK_RELEASE;
  const checked = await contract('status', 'widget', ...options);
  assert.equal(checked.records[0].script.codeHash, simple.releases[0].lastConfirmed.type_id);
  assert.equal((await contract('upgrade', 'widget', ...options)).releases[0].status, 'unchanged');
  assert.equal(next.releases[0].status, 'confirmed');
  assert.equal(next.releases[0].lastConfirmed.type_id, simple.releases[0].lastConfirmed.type_id);
  assert.equal(json(managedScripts).devnet.counter.codeHash, changed.typeId);
  console.log('PASS one-step managed deployment, upgrade and partial export');
  if (legacyCli) {
    // Use an independent release as the original writer. Keep the original
    // receipt, including the historical data-only capacity and basename.
    const previous = fs.realpathSync(legacyCli);
    const oldCmd = async (...args) =>
      (await promisify(execFile)(process.execPath, [previous, ...args], { cwd: project, env, timeout: 90000 })).stdout;
    assert.equal((await oldCmd('--version')).trim(), '0.5.1');
    const oldName = 'legacy-counter';
    const legacyDir = path.join(project, 'v051');
    const oldFile = path.join(project, oldName);
    fs.copyFileSync(path.join(chain, 'specs', 'always_success'), oldFile);
    await oldCmd('deploy', '--target', oldName, '--output', legacyDir, '--network', 'devnet', '--yes', '--type-id');
    const oldHistory = path.join(legacyDir, 'devnet', oldName, 'migrations');
    const migration = path.join(
      oldHistory,
      fs.readdirSync(oldHistory).find((f) => f.endsWith('.json')),
    );
    const original = json(migration).cell_recipes[0];
    assert.equal(original.occupied_capacity, fs.statSync(oldFile).size * 1e8);
    assert.equal(original.cell_capacity, undefined);
    const location = ['--output', legacyDir];
    // A receipt-only import must keep the v0.5.1 TOML usable. Supply the
    // matching artifact and ID when upgrading, without another import.
    const imported = await contract('import', 'v051-counter', '--migration', migration, ...location);
    assert.equal(imported.records[0].exportKey, oldName);
    fs.copyFileSync(path.join(chain, 'specs', 'sudt'), oldFile);
    const upgraded = await contract('upgrade', oldName, '--id', 'v051-counter', ...location);
    assert.equal(upgraded.releases[0].lastConfirmed.type_id, original.type_id);
    const current = json(path.join(legacyDir, 'scripts.json')).devnet[oldName];
    assert.equal(current.codeHash, original.type_id);
    assert.equal(current.dataHash, ccc.hashCkb(fs.readFileSync(oldFile)));
    assert.notEqual(ccc.CellDep.from(current.cellDeps[0].cellDep).outPoint.txHash, original.tx_hash);
    assert.deepEqual(json(migration).cell_recipes[0], original);
    console.log('PASS real OffCKB v0.5.1 deployment, receipt-only import, explicit artifact upgrade and CCC consumer');
  }
  if (process.platform !== 'win32') {
    // Run the published template with this checkout's CLI, even if a global
    // offckb is installed. Use two files so both batch exports are exercised.
    const app = path.join(root, 'template app');
    fs.mkdirSync(path.join(app, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(repo, 'templates/v4/base-template/scripts/deploy.js'), path.join(app, 'deploy.mjs'));
    fs.writeFileSync(path.join(app, 'offckb'), '#!/bin/sh\nexec "$LOCAL_NODE" "$LOCAL_CLI" "$@"\n', { mode: 0o755 });
    const files = { 'first.bc': Buffer.from('first contract'), 'second.bc': Buffer.alloc(450 * 1024, 0x42) };
    for (const [name, data] of Object.entries(files)) fs.writeFileSync(path.join(app, 'dist', name), data);
    const key = path.join(project, 'test.key');
    const runTemplate = (...extra) =>
      promisify(execFile)(process.execPath, ['deploy.mjs', '--', '--network', 'devnet', '--yes', ...extra], {
        cwd: app,
        env: {
          ...env,
          PATH: app + path.delimiter + env.PATH,
          LOCAL_NODE: process.execPath,
          LOCAL_CLI: cli,
          OFFCKB_DEPLOYMENT_DIR: '',
        },
        timeout: 120000,
      });
    await assert.rejects(runTemplate('--privkey-file', ''), /non-empty --privkey-file/);
    await assert.rejects(runTemplate('--output', ''), /Expected a deployment directory/);
    const { stdout, stderr } = await runTemplate('--privkey-file', key, '--output', 'deployment-devnet-2');
    assert(!(stdout + stderr).includes(read(key).trim()));
    assert(!fs.existsSync(path.join(app, 'deployment')));
    const scripts = json(path.join(app, 'deployment-devnet-2', 'scripts.json')).devnet;
    for (const [name, data] of Object.entries(files)) {
      assert.equal(scripts[name].dataHash, ccc.hashCkb(data));
      assert.equal(scripts[name].hashType, 'data2');
      assert(stdout.includes('Data hash: ' + scripts[name].codeHash));
      assert(stdout.includes(`scripts.devnet[${JSON.stringify(name)}]`));
    }
    fs.writeFileSync(path.join(app, 'dist', 'first.js'), 'bundle');
    fs.writeFileSync(path.join(app, 'dist', 'first.js.map'), 'map');
    await assert.rejects(runTemplate('--only', '*.bc', '--exclude', '*.bc', '--fail-on-empty'), /No deployable/);
    await runTemplate('--only', 'first.*', '--fail-on-empty', '--privkey-file', key);
    assert.deepEqual(Object.keys(json(path.join(app, 'deployment', 'scripts.json')).devnet), ['first.bc']);
    fs.rmSync(path.join(app, 'dist', 'second.bc'));
    await runTemplate('--privkey-file', key);
    assert.equal(
      json(path.join(app, 'deployment', 'scripts.json')).devnet['first.bc'].dataHash,
      ccc.hashCkb(files['first.bc']),
    );
    // Follow the generated deployment guide with both record directories.
    for (const [dir, names] of [
      ['deployment', ['first.bc']],
      ['deployment-devnet-2', Object.keys(files)],
    ]) {
      for (const action of ['list', 'status']) {
        const { records } = await contract(action, '--network', 'devnet', '--output', path.join(app, dir));
        assert.deepEqual(records.map((r) => r.id).sort(), names);
        assert(records.every((r) => r.usable));
      }
    }
    // Declining a deployment is a successful CLI exit without any broadcast.
    fs.writeFileSync(path.join(app, 'offckb'), '#!/bin/sh\necho "Deployment cancelled."\n');
    fs.renameSync(path.join(app, 'dist', 'first.bc'), path.join(app, 'dist', 'upper.BC'));
    fs.writeFileSync(path.join(app, 'dist', '.bc'), 'dotfile');
    const cancelled = await runTemplate();
    assert.match(cancelled.stdout, /Found 1 contract\(s\): upper/);
    assert.match(cancelled.stdout, /Deployment cancelled/);
    assert.doesNotMatch(cancelled.stdout, /successfully deployed|deployment completed/i);
    console.log(
      'PASS v4 template with empty environment fallback, explicit output, private key file and two .bc contracts including 450 KiB',
    );
  }
  const managed = JSON.parse(await invoke('--json', 'plugin', 'which', 'ckb-cli')).path;
  assert.equal(path.dirname(managed), path.join(root, 'plugins', 'native', 'ckb-cli'));
  fs.appendFileSync(managed, 'modified');
  await assert.rejects(prepare('deploy', 'template.bc'), /Unverified ckb-cli/);
  assert.deepEqual(fs.readdirSync(path.join(root, 'plugins', 'tmp')), []);
  console.log('PASS test-only signing, dry runs, isolated upgrade confirmation and stale input rejection');
} finally {
  await Promise.all(
    children.map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = new Promise((resolve) => child.once('close', resolve));
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      await done;
      clearTimeout(timer);
    }),
  );
  fs.rmSync(root, { recursive: true, force: true });
}
