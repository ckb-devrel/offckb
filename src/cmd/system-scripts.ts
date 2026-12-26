import { SystemScriptName, SystemScriptsRecord } from '../scripts/type';
import { Network, NetworkOption } from '../type/base';
import { MAINNET_SYSTEM_SCRIPTS, TESTNET_SYSTEM_SCRIPTS } from '../scripts/public';
import { logger } from '../util/logger';
import { resolveDevnetSystemScripts, toCCCKnownScripts } from '../scripts/private';
import { genSystemScriptsJsonFile, writeJsonFile } from '../scripts/gen';

export enum PrintStyle {
  system = 'system',
  lumos = 'lumos',
  ccc = 'ccc',
}
export interface PrintProps extends NetworkOption {
  style?: PrintStyle;
}

export interface ExportProps {
  output: string;
  style?: PrintStyle;
  network?: Network;
}

interface ResolvedSystemScripts {
  scripts: SystemScriptsRecord;
  label: string;
  addressPrefix: 'ckb' | 'ckt';
}

function resolveSystemScripts(network: Network): ResolvedSystemScripts {
  if (network === Network.mainnet) {
    return { scripts: MAINNET_SYSTEM_SCRIPTS, label: 'MAINNET', addressPrefix: 'ckb' };
  }
  if (network === Network.testnet) {
    return { scripts: TESTNET_SYSTEM_SCRIPTS, label: 'TESTNET', addressPrefix: 'ckt' };
  }

  const resolved = resolveDevnetSystemScripts();
  if (resolved == null) {
    throw new Error('Unable to resolve the devnet system scripts.');
  }
  // Display label and address prefix follow the chain the devnet actually
  // runs: a fork carries the source chain's genesis, scripts and prefix.
  return {
    scripts: resolved.scripts,
    label: resolved.forkedFrom ? `DEVNET (fork of ${resolved.forkedFrom.toUpperCase()})` : 'DEVNET',
    addressPrefix: resolved.forkedFrom === 'mainnet' ? 'ckb' : 'ckt',
  };
}

function toExportData({ scripts, addressPrefix }: ResolvedSystemScripts, style: PrintStyle) {
  switch (style) {
    case PrintStyle.lumos:
      return toLumosConfig(scripts, addressPrefix);
    case PrintStyle.ccc:
      return toCCCKnownScripts(scripts);
    case PrintStyle.system:
      return scripts;
  }
}

export async function printSystemScripts({ style = PrintStyle.system, network = Network.devnet }: PrintProps) {
  const resolved = resolveSystemScripts(network);
  if (style === PrintStyle.system) {
    return printInSystemStyle(resolved.scripts, resolved.label);
  }
  // The JSON is the command's primary output: it must reach stdout even when
  // LOG_LEVEL silences info logs, and must not corrupt the single JSON result
  // line in --json mode.
  const scripts = toExportData(resolved, style);
  if (!logger.isJsonMode()) process.stdout.write(`${JSON.stringify(scripts, null, 2)}\n`);
  logger.result({ command: 'system-scripts', network, exportStyle: style, scripts });
}

export async function exportSystemScripts({ output, style, network }: ExportProps) {
  // A bare `--output` keeps the all-networks file that project templates import.
  if (style == null && network == null) {
    return genSystemScriptsJsonFile(output);
  }
  const resolved = resolveSystemScripts(network ?? Network.devnet);
  writeJsonFile(output, toExportData(resolved, style ?? PrintStyle.system));
}

export function printInSystemStyle(systemScripts: SystemScriptsRecord, label: string) {
  logger.info(`*** CKB ${label} System Scripts ***\n`);
  for (const [name, script] of Object.entries(systemScripts)) {
    logger.info(`- name: ${name}`);
    if (script == null) {
      logger.info(`  undefined\n`);
      continue;
    }
    logger.info(`  file: ${script.file}`);
    logger.info(`  code_hash: ${script.script.codeHash}`);
    logger.info(`  hash_type: ${script.script.hashType}`);
    logger.info(`  cellDeps: ${JSON.stringify(script.script.cellDeps, null, 2)}\n`);
  }
}

const LUMOS_SCRIPTS: { key: string; name: SystemScriptName; shortId?: number }[] = [
  { key: 'SECP256K1_BLAKE160', name: SystemScriptName.secp256k1_blake160_sighash_all, shortId: 1 },
  { key: 'SECP256K1_BLAKE160_MULTISIG', name: SystemScriptName.secp256k1_blake160_multisig_all },
  { key: 'DAO', name: SystemScriptName.dao, shortId: 2 },
  { key: 'SUDT', name: SystemScriptName.sudt },
  { key: 'XUDT', name: SystemScriptName.xudt },
  { key: 'OMNILOCK', name: SystemScriptName.omnilock },
  { key: 'ANYONE_CAN_PAY', name: SystemScriptName.anyone_can_pay },
  { key: 'SPORE', name: SystemScriptName.spore },
  { key: 'SPORE_CLUSTER', name: SystemScriptName.spore_cluster },
  { key: 'ALWAYS_SUCCESS', name: SystemScriptName.always_success },
  { key: 'SPORE_CLUSTER_AGENT', name: SystemScriptName.spore_cluster_agent },
  { key: 'SPORE_CLUSTER_PROXY', name: SystemScriptName.spore_cluster_proxy },
  { key: 'SPORE_LUA', name: SystemScriptName.spore_extension_lua },
];

export function toLumosConfig(scripts: SystemScriptsRecord, addressPrefix: 'ckb' | 'ckt' = 'ckt') {
  // A custom devnet may lack some scripts; leave those out of the config.
  const entries = LUMOS_SCRIPTS.flatMap(({ key, name, shortId }) => {
    const script = scripts[name]?.script;
    if (script == null) return [];
    const { outPoint, depType } = script.cellDeps[0].cellDep;
    const config = {
      CODE_HASH: script.codeHash,
      HASH_TYPE: script.hashType,
      TX_HASH: outPoint.txHash,
      INDEX: '0x' + outPoint.index.toString(16),
      DEP_TYPE: depType,
      ...(shortId == null ? {} : { SHORT_ID: shortId }),
    };
    return [[key, config] as const];
  });
  return { PREFIX: addressPrefix, SCRIPTS: Object.fromEntries(entries) };
}
