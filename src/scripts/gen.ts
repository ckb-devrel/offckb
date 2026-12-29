import * as fs from 'fs';
import publicScripts from './public';
import { NetworkSystemScripts } from './type';
import path from 'path';
import { isAbsolutePath } from '../util/fs';
import { getDevnetSystemScriptsFromListHashes } from './private';

export function genSystemScripts(): NetworkSystemScripts | null {
  const devnetScripts = getDevnetSystemScriptsFromListHashes();
  if (devnetScripts != null) {
    const networkScripts: NetworkSystemScripts = {
      devnet: devnetScripts,
      testnet: publicScripts.testnet,
      mainnet: publicScripts.mainnet,
    };
    return networkScripts;
  }
  return null;
}

export function writeJsonFile(filePath: string, data: unknown) {
  let outputFilePath = filePath;
  if (!isAbsolutePath(filePath)) {
    outputFilePath = path.resolve(process.cwd(), filePath);
  }
  fs.mkdirSync(path.dirname(outputFilePath), { recursive: true });
  fs.writeFileSync(outputFilePath, JSON.stringify(data, null, 2));
}

export function genSystemScriptsJsonFile(filePath: string) {
  const scripts = genSystemScripts();
  if (!scripts) throw new Error('Unable to resolve the devnet system scripts.');
  writeJsonFile(filePath, scripts);
}
