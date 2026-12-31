import { confirm } from '@inquirer/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../util/logger';
import { Network } from '../type/base';
import { deploymentArtifactPath } from './toml';
import { getMigrationFolderPath, migrationFiles } from './migration';
import { Workspace, RecordEntry } from './workspace';

export function checkDirectoryMode(
  name: string,
  previousTypeId: boolean | undefined,
  typeId: boolean,
  firstOnly = false,
) {
  if (previousTypeId === undefined) return;
  if (firstOnly)
    throw new Error('Deployment history changed after the prompt. Review it before deploying ' + name + '.');
  if (previousTypeId && !typeId)
    throw new Error(name + ' requires --type-id to upgrade. Use --exclude to deploy plain builds separately.');
  if (!previousTypeId && typeId)
    throw new Error(
      name +
        ' has a plain deployment. Omit --type-id for plain builds or use --exclude to deploy Type ID builds separately.',
    );
}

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
      const folder = getMigrationFolderPath(output, name, network);
      return (
        entries.some((c) => c.id === options.id || c.id === name || c.exportKey === name || c.file === binding) ||
        ws.scripts[network][name] ||
        fs.lstatSync(folder, { throwIfNoEntry: false })?.isSymbolicLink() ||
        migrationFiles(folder).length > 0
      );
    })
  )
    return false;
  return confirm({
    message: 'Enable Type ID upgrades (+65 CKB per Cell)? Without Type ID, changing the code changes its identity.',
    default: false,
  });
}
