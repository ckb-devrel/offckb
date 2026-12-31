import fs from 'node:fs';
import path from 'node:path';
import { readSettings } from '../cfg/setting';
import { PluginContext } from '../plugins/context';
import { identifyPublicChainByGenesisHash, MAINNET_GENESIS_HASH, TESTNET_GENESIS_HASH } from '../scripts/const';
import { resolveDevnetSystemScriptsFromListHashes } from '../scripts/private';
import publicScripts from '../scripts/public';
import { SystemScriptsRecord } from '../scripts/type';
import { callJsonRpc } from '../util/json-rpc';
import { getDevnetListHashes } from '../util/list-hashes';
import { Network } from '../type/base';

export interface DeployChain {
  network: Network;
  genesisHash: string;
  instanceHash: string;
  rpcUrl: string;
  scripts: Partial<SystemScriptsRecord>;
  verify(): Promise<void>;
}

export function networkOf(value?: string): Network {
  if (value === undefined || value === 'devnet') return Network.devnet;
  if (value === 'testnet') return Network.testnet;
  if (value === 'mainnet') return Network.mainnet;
  throw new Error('Unknown deployment network');
}

export async function verifyDevnet(devnet: Pick<PluginContext['devnet'], 'kind' | 'genesisHash' | 'rpcUrl'>) {
  const { kind, genesisHash, rpcUrl } = devnet;
  if (
    kind !== 'pure-devnet' ||
    !genesisHash ||
    !/^0x[0-9a-f]{64}$/.test(genesisHash) ||
    identifyPublicChainByGenesisHash(genesisHash)
  ) {
    throw new Error('A running, non-fork OffCKB Devnet is required. Check `offckb devnet info` and `offckb node`.');
  }
  const url = new URL(rpcUrl);
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(url.hostname) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new Error('Contract preparation requires a local loopback Devnet HTTP RPC.');
  }
  const rpc = (method: string, params: string[] = []) => callJsonRpc(rpcUrl, method, params, 5000);
  const [genesis, info, consensus, indexer, tip] = await Promise.all([
    rpc('get_block_hash', ['0x0']),
    rpc('get_blockchain_info'),
    rpc('get_consensus'),
    rpc('get_indexer_tip'),
    rpc('get_tip_block_number'),
  ]);
  if (genesis !== genesisHash || info?.chain !== 'ckb_dev' || consensus?.permanent_difficulty_in_dummy !== true)
    throw new Error('Devnet RPC does not match the local chain and Dummy consensus.');
  const isHeight = (n: unknown) => typeof n === 'string' && /^0x[0-9a-f]{1,16}$/.test(n);
  if (!isHeight(indexer?.block_number) || !isHeight(tip) || BigInt(indexer.block_number) + BigInt(1) < BigInt(tip))
    throw new Error('Devnet indexer is not ready. Wait for it to catch up and retry.');
  return genesisHash;
}

export async function verifyPublic(network: Network.mainnet | Network.testnet, rpcUrl: string) {
  const url = new URL(rpcUrl);
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  )
    throw new Error('Use a trusted HTTPS RPC endpoint in the selected network settings.');
  const [genesis, info, consensus, tip, indexer] = await Promise.all([
    callJsonRpc(rpcUrl, 'get_block_hash', ['0x0']),
    callJsonRpc(rpcUrl, 'get_blockchain_info', []),
    callJsonRpc(rpcUrl, 'get_consensus', []),
    callJsonRpc(rpcUrl, 'get_tip_block_number', []),
    callJsonRpc(rpcUrl, 'get_indexer_tip', []),
  ]);
  const main = network === Network.mainnet;
  if (
    genesis !== (main ? MAINNET_GENESIS_HASH : TESTNET_GENESIS_HASH) ||
    info?.chain !== (main ? 'ckb' : 'ckb_testnet') ||
    info.is_initial_block_download !== false ||
    consensus?.permanent_difficulty_in_dummy !== false ||
    !/^0x[a-f0-9]+$/.test(tip) ||
    !/^0x[a-f0-9]+$/.test(indexer?.block_number) ||
    BigInt(indexer.block_number) + BigInt(2) < BigInt(tip)
  )
    throw new Error('Wrong chain, fork or unsynchronized public RPC. Check the selected network and indexer.');
  return genesis as string;
}

// Resolve RPC only from local settings. Plans and plugin output never supply endpoints.
export async function deploymentChain(network: Network): Promise<DeployChain> {
  const settings = readSettings({ strict: true });
  const { rpcUrl } = settings[network];
  if (network !== Network.devnet) {
    const genesisHash = await verifyPublic(network, rpcUrl);
    return {
      network,
      rpcUrl,
      genesisHash,
      instanceHash: genesisHash,
      scripts: publicScripts[network],
      verify: async () => {
        await verifyPublic(network, rpcUrl);
      },
    };
  }
  const hashes = getDevnetListHashes(undefined, undefined, 3000);
  const local = hashes && resolveDevnetSystemScriptsFromListHashes(hashes);
  const forkFile = path.join(settings.devnet.configPath, 'fork.json');
  if (!local || local.forkedFrom || fs.existsSync(forkFile))
    throw new Error('A running, non-fork OffCKB Devnet is required. Start it with offckb node.');
  const { genesisHash, scripts } = local;
  const check = async () => {
    if (fs.existsSync(forkFile)) throw new Error('Devnet changed to a fork.');
    await verifyDevnet({ kind: 'pure-devnet', genesisHash, rpcUrl });
    const first = await callJsonRpc(rpcUrl, 'get_block_hash', ['0x1'], 5000);
    if (typeof first !== 'string' || !/^0x[0-9a-f]{64}$/.test(first))
      throw new Error('Wait for the first Devnet block before deploying.');
    return first;
  };
  const instanceHash = await check();
  return {
    network,
    rpcUrl,
    genesisHash,
    instanceHash,
    scripts,
    verify: async () => {
      if ((await check()) !== instanceHash) throw new Error('Devnet was reset. Prepare again.');
    },
  };
}
