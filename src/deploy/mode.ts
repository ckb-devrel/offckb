import { confirm } from '@inquirer/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../util/logger';
import { Network } from '../type/base';
import { deploymentArtifactPath } from './toml';
import { getMigrationFolderPath, migrationFiles } from './migration';
import { Workspace, RecordEntry, pendingBinding, withOutputLock } from './workspace';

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
  const missing = (file: string) => !fs.statSync(file, { throwIfNoEntry: false })?.isFile();
  return entries.some((c) => {
    if (!c.managed) return false;
    const pending = pendingBinding(c);
    return !activeBinding(c) || missing(c.file) || (pending !== undefined && pending !== c.file && missing(pending));
  });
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
  let ws = new Workspace(path.resolve(output));
  if (ws.recoveryHint(network)) {
    // Recheck after acquiring the lock. Its quarantine step withdraws stale
    // dependencies even when we stop before showing the interactive prompt.
    ws = await withOutputLock(output, async (locked) => {
      const recovery = locked.recoveryHint(network);
      if (recovery) throw new Error(recovery);
      return locked;
    });
  }
  const entries = ws.entries(network);
  if (options.directoryRun && missingManagedBuild(entries)) {
    logger.warn(
      'New directory Type IDs are unavailable because a managed build is missing or unbound. Check contract status and restore the build, or use contract deploy --type-id for a new contract.',
    );
    return false;
  }
  if (
    targets.some((file) => {
      const name = path.basename(file);
      const binding = deploymentArtifactPath(file);
      const folder = getMigrationFolderPath(output, name, network);
      if (ws.hasWithdrawnName(network, name, options.id ?? name)) return true;
      const names = new Set([ws.nameKey(name), ws.nameKey(options.id ?? name)]);
      if (
        entries.some(
          (c) =>
            names.has(ws.nameKey(c.id)) ||
            names.has(ws.nameKey(c.exportKey)) ||
            c.file === binding ||
            pendingBinding(c) === binding,
        )
      )
        return true;
      ws.lookup(network, options.id ?? name, name);
      ws.assertArtifact(network, options.id ?? name, binding);
      if (fs.lstatSync(path.join(path.dirname(folder), 'deployment.toml'), { throwIfNoEntry: false })) return true;
      const dir = fs.lstatSync(folder, { throwIfNoEntry: false });
      if (dir && !dir.isDirectory()) {
        logger.warn('Cannot offer a new Type ID with an invalid migrations directory. Check the history in ' + folder);
        return true;
      }
      return (
        Object.keys(ws.scripts[network]).some((key) => names.has(ws.nameKey(key))) || migrationFiles(folder).length > 0
      );
    })
  )
    return false;
  return confirm({
    message: 'Enable Type ID upgrades (+65 CKB per Cell)? Without Type ID, changing the code changes its identity.',
    default: false,
  });
}
