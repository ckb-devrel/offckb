import { atomic } from './workspace';
import path from 'path';
import { MyScriptsRecord, NetworkMyScripts } from '../scripts/type';
import { Network } from '../type/base';
import fs from 'fs';

export function generateScriptInfoJsonFile(
  network: Network,
  myScriptsRecord: MyScriptsRecord,
  outputFilePath: string,
  options: { withdraw?: string; onReplaced?: () => void } = {},
) {
  let scripts: NetworkMyScripts = {
    devnet: {},
    testnet: {},
    mainnet: {},
  };

  // read the output file first if it exists
  if (fs.existsSync(outputFilePath)) {
    const existingScripts: NetworkMyScripts = JSON.parse(fs.readFileSync(outputFilePath, 'utf8')) as NetworkMyScripts;
    scripts = {
      ...existingScripts,
      devnet: existingScripts.devnet ?? {},
      testnet: existingScripts.testnet ?? {},
      mainnet: existingScripts.mainnet ?? {},
    };
    // Merge (not replace) the network record so partial/selective deployments
    // preserve previously recorded contracts that were not part of this run.
    scripts[network] = { ...scripts[network], ...myScriptsRecord };
  } else {
    scripts[network] = myScriptsRecord;
  }

  if (options.withdraw) delete scripts[network][options.withdraw];
  fs.mkdirSync(path.dirname(outputFilePath), { recursive: true });
  atomic(outputFilePath, JSON.stringify(scripts, null, 2), { publicFile: true, onReplaced: options.onReplaced });
}
