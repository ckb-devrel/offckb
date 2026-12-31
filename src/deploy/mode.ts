import { confirm } from '@inquirer/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../util/logger';
import { Network } from '../type/base';
import { deploymentArtifactPath } from './toml';
import { findReceipt } from './prepare';
import { Workspace, RecordEntry } from './workspace';

export function activeBinding(entry: RecordEntry) {
  return !!entry.file && !entry.artifactWithdrawn && !entry.ownershipWithdrawn;
}

export function missingManagedBuild(entries: RecordEntry[]) {
  return entries.some(
    (c) => c.managed && (!activeBinding(c) || !fs.statSync(c.file, { throwIfNoEntry: false })?.isFile()),
  );
}

export async function firstDeploymentMode(
  network: Network,
  output: string,
  targets: string[],
  options: { typeId?: boolean; yes?: boolean; id?: string; directoryRun?: boolean },
) {
  if (
    options.typeId ||
    options.yes ||
    process.env.CI ||
    logger.isJsonMode() ||
    !process.stdin.isTTY ||
    !process.stdout.isTTY
  )
    return !!options.typeId;
  const ws = new Workspace(path.resolve(output));
  const entries = ws.entries(network);

  if (ws.recoveryHint(network) || (options.directoryRun && missingManagedBuild(entries))) return false;
  if (
    targets.some((file) => {
      const name = path.basename(file);
      const binding = deploymentArtifactPath(file);
      return (
        entries.some((c) => c.id === options.id || c.id === name || c.exportKey === name || c.file === binding) ||
        ws.scripts[network][name] ||
        findReceipt('inspect', name, { network, output })
      );
    })
  )
    return false;
  return confirm({
    message: 'Enable Type ID upgrades (+65 CKB per Cell)? Without Type ID, changing the code changes its identity.',
    default: false,
  });
}
