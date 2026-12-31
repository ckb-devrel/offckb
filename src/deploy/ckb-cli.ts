import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { confirm } from '@inquirer/prompts';
import { catalogEntry } from '../plugins/catalog';
import os from 'node:os';
import { deploymentChain, DeployChain } from './chain';
import { Network } from '../type/base';
export { verifyDevnet } from './chain';
import { installNativeTool } from '../plugins/native';
import { runPluginChild } from '../plugins/run';
import { preparePluginExecution } from '../plugins/sandbox';
import { acquirePlugin, getNativeRegistration, listPlugins } from '../plugins/store';
import { logger } from '../util/logger';

const INSTALL = 'offckb plugin install ckb-cli --allow devnet-read';
const VERSION = '2.0.0';

export interface DeployTool extends DeployChain {
  directory: string;
  sign(info: unknown, key: { raw: string } | { file: string }): Promise<unknown>;
  identity: { version: string; binarySha256: string };
  generate(fromAddress: string, feeRate: number): Promise<unknown>;
}

// An interactive first run may offer installation. Never replace a user's own tool or
// silently grant a new permission to an existing installation.
async function ensureInstalled(reserved: ReadonlySet<string>) {
  const tool = catalogEntry('ckb-cli')!.install;
  if (tool.version !== VERSION) throw new Error('Unsupported ckb-cli catalog version for contract preparation');
  const installed = getNativeRegistration('ckb-cli');
  if (installed) {
    if (installed.binary.source.kind !== 'catalog' || installed.binary.source.id !== tool.name)
      throw new Error('Contract preparation requires the official ckb-cli catalog tool. Check `offckb plugin list`.');
    if (installed.binary.binarySha256 && installed.binary.version === VERSION) return tool;
  }
  const interactive =
    process.stdin.isTTY && process.stderr.isTTY && process.stdout.isTTY && !process.env.CI && !logger.isJsonMode();
  if (
    !interactive ||
    (!installed && listPlugins(reserved).some((p) => p.command === 'ckb-cli')) ||
    !(await confirm({
      message: `Install the official ckb-cli ${VERSION} native tool on PATH with read-only Devnet RPC access? It runs with your user permissions.`,
      default: false,
    }))
  ) {
    throw new Error(`Contract preparation needs the pinned ckb-cli. Run \`${INSTALL}\`.`);
  }
  await installNativeTool(tool, 'latest', {
    sourceKind: 'catalog',
    requested: 'ckb-cli',
    allow: ['devnet-read'],
    reserved,
  });
  return tool;
}

export async function withDeployTool<T>(
  reserved: ReadonlySet<string>,
  use: (tool: DeployTool) => Promise<T>,
  target: Network | DeployChain = Network.devnet,
): Promise<T> {
  const expected = await ensureInstalled(reserved);
  const lease = acquirePlugin('ckb-cli');
  let directory: string | undefined;
  let execution: Awaited<ReturnType<typeof preparePluginExecution>> | undefined;
  try {
    const { plugin } = lease;
    // Check again under the lease. A linked package or same-name directory install
    // must never receive a deployment invocation, even if its version string matches.
    const registration = getNativeRegistration('ckb-cli');
    const binary = registration?.binary;
    if (
      !binary ||
      binary.source.kind !== 'catalog' ||
      binary.source.id !== expected.name ||
      binary.version !== VERSION ||
      plugin.kind !== 'binary' ||
      plugin.version !== VERSION ||
      plugin.name !== expected.name ||
      !plugin.entry ||
      !isDeepStrictEqual(plugin.permissions, expected.permissions) ||
      !isDeepStrictEqual(plugin.execution, expected.execution) ||
      !registration?.permissions.includes('devnet-read') ||
      !binary.binarySha256 ||
      createHash('sha256').update(fs.readFileSync(plugin.entry)).digest('hex') !== binary.binarySha256
    ) {
      throw new Error(`Unverified ckb-cli installation. Remove it and run \`${INSTALL}\`.`);
    }
    const chain = typeof target === 'string' ? await deploymentChain(target) : target;
    await chain.verify();
    execution = await preparePluginExecution(plugin, undefined, lease.readPaths, [], 0, lease.mode, chain.rpcUrl);
    const prepared = execution;
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'offckb-contract-'));
    directory = cwd;
    const run = async (operation: 'gen-txs' | 'sign-txs', args: string[]) => {
      await runPluginChild(
        {
          ...prepared,
          cwd,
          env: { ...prepared.env, CKB_CLI_HOME: path.join(cwd, 'cli-home') },
          args: [
            ...prepared.args,
            '--local-only',
            '--output-format',
            'json',
            'deploy',
            operation,
            ...args,
            '--info-file',
            operation + '.json',
          ],
        },
        { name: 'ckb-cli deploy ' + operation, timeoutMs: 60000, sensitive: operation === 'sign-txs' },
      );
      const file = path.join(cwd, operation + '.json');
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Invalid ckb-cli transaction file');
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    };
    return await use({
      ...chain,
      directory: cwd,
      identity: { version: VERSION, binarySha256: binary.binarySha256 },
      async generate(address, rate) {
        const result = await run('gen-txs', [
          '--from-address',
          address,
          '--fee-rate',
          String(rate),
          '--deployment-config',
          'deployment.toml',
          '--migration-dir',
          'migrations',
        ]);
        await chain.verify();
        return result;
      },
      async sign(info, key) {
        fs.writeFileSync(path.join(cwd, 'sign-txs.json'), JSON.stringify(info), { mode: 0o600, flag: 'wx' });
        const keyPath = 'file' in key ? fs.realpathSync(key.file) : path.join(cwd, 'dev.key');
        if ('raw' in key) {
          if (chain.network === Network.mainnet) throw new Error('Mainnet requires a separate signing key file.');
          fs.writeFileSync(keyPath, key.raw.slice(2), { mode: 0o600, flag: 'wx' });
        }
        try {
          return await run('sign-txs', ['--add-signatures', '--privkey-path', keyPath]);
        } finally {
          if ('raw' in key) fs.rmSync(keyPath, { force: true });
        }
      },
    });
  } finally {
    try {
      execution?.dispose();
    } finally {
      try {
        if (directory) fs.rmSync(directory, { recursive: true, force: true });
      } finally {
        lease.release();
      }
    }
  }
}
