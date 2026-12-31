import { confirm } from '@inquirer/prompts';
import fs from 'node:fs';
import path from 'node:path';
import { logger } from '../util/logger';
import { Network } from '../type/base';
import { deploymentArtifactPath } from './toml';
import { Workspace } from './workspace';

export async function firstDeploymentMode(
  network: Network,
  output: string,
  targets: string[],
  options: { typeId?: boolean; yes?: boolean; id?: string },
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

  if (
    targets.some((file) => {
      const name = path.basename(file);
      const binding = deploymentArtifactPath(file);
      return (
        entries.some((c) => c.id === options.id || c.id === name || c.exportKey === name || c.file === binding) ||
        ws.scripts[network][name] ||
        fs.existsSync(path.join(output, network, name, 'migrations'))
      );
    })
  )
    return false;
  return confirm({
    message: 'Enable Type ID upgrades (+65 CKB per Cell)? Without Type ID, changing the code changes its identity.',
    default: false,
  });
}
