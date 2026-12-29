import { readSettings } from '../cfg/setting';
import { ForkNetworkConfig, MAINNET_FORK_KEY_WARNING, readForkNetworkConfig, readForkState } from '../devnet/fork';
import { checkNodeReadiness } from '../devnet/readiness';
import { logger } from '../util/logger';

// Kept for scripts that read the JSON output. True needs both an isolated config and no peers.
function isNetworkIsolated(config: ForkNetworkConfig, peers: number | undefined): boolean | undefined {
  if (config.status === 'changed' || (peers != null && peers > 0)) return false;
  return config.status === 'isolated' && peers === 0 ? true : undefined;
}

export async function devnetInfo() {
  const settings = readSettings();
  const fork = readForkState(settings.devnet.configPath);
  const readiness = await checkNodeReadiness(settings.devnet.rpcUrl);
  const indexerReady = readiness.indexerTip != null && readiness.indexerLag === BigInt(0);
  const networkConfig = fork ? readForkNetworkConfig(settings.devnet.configPath) : undefined;
  const changedSettings = networkConfig?.status === 'changed' ? networkConfig.changedSettings : undefined;
  const result = {
    command: 'devnet.info',
    kind: fork ? `fork-of-${fork.source}` : 'pure-devnet',
    configPath: settings.devnet.configPath,
    rpcUrl: settings.devnet.rpcUrl,
    proxyUrl: `http://127.0.0.1:${settings.devnet.rpcProxyPort}`,
    ready: readiness.ready,
    nodeTip: readiness.nodeTip?.toString(),
    indexerTip: readiness.indexerTip?.toString(),
    indexerLag: readiness.indexerLag?.toString(),
    indexerReady,
    peers: readiness.peers,
    networkConfig: networkConfig?.status,
    networkConfigChanges: changedSettings,
    networkIsolated: networkConfig && isNetworkIsolated(networkConfig, readiness.peers),
    error: readiness.error,
    fork,
  };

  logger.info(`Devnet: ${result.kind}`);
  logger.info(`RPC: ${result.rpcUrl}`);
  logger.info(`Proxy RPC: ${result.proxyUrl}`);
  logger.info(`Node ready: ${result.ready ? 'yes' : 'no'}`);
  if (readiness.nodeTip != null) logger.info(`Node tip: ${readiness.nodeTip}`);
  if (readiness.indexerTip != null) logger.info(`Indexer tip: ${readiness.indexerTip}`);
  if (readiness.indexerLag != null) {
    const message = `Indexer lag: ${readiness.indexerLag}`;
    if (readiness.indexerLag > BigInt(0)) logger.warn(`${message}; indexed queries may be stale.`);
    else logger.info(message);
  }
  logger.info(`Indexer ready: ${indexerReady ? 'yes' : 'no'}`);
  if (fork || readiness.peers != null) logger.info(`Peers connected now: ${readiness.peers ?? 'unknown'}`);
  if (networkConfig?.status === 'isolated') {
    logger.info('Fork network config: isolated (ckb.toml allows no peers)');
  } else if (changedSettings) {
    logger.warn(
      `Fork network config: changed (${changedSettings.join(', ')} in ckb.toml). The node may connect to public peers.`,
    );
  } else if (networkConfig) {
    logger.warn('Fork network config: unknown (could not read the network settings in ckb.toml)');
  }
  if (fork && readiness.peers != null && readiness.peers > 0) {
    logger.warn('A forked devnet has connected peers. Stop it and inspect ckb.toml before signing or mining.');
  }
  if (fork?.source === 'mainnet') {
    logger.warn(`MAINNET FORK REPLAY RISK: ${MAINNET_FORK_KEY_WARNING}`);
  }
  if (readiness.error) logger.warn(readiness.error);
  logger.result(result);
  return result;
}
