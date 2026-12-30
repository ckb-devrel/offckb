import { createHash } from 'node:crypto';
import accounts from '../../account/account.json';
import { ccc } from '@ckb-ccc/core';
import { deployerAccount, ckbDevnetMinerAccount } from '../cfg/account';
import { Network } from '../type/base';
import { normalizePrivKey } from '../util/validator';

export function safeName(name: string) {
  if (
    typeof name !== 'string' ||
    !name.trim() ||
    /[/\\:\x00-\x1f\x7f]/.test(name) ||
    /[. ]$/.test(name) ||
    ['__proto__', 'prototype', 'constructor'].includes(name) ||
    name.length > 200 ||
    Buffer.byteLength(name, 'utf8') > 255 ||
    Buffer.from(name, 'utf8').toString('utf8') !== name
  )
    throw new Error('Invalid contract ID or deployment name');
  return name;
}

export function sha256(data: string | Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

// JSON field order and indentation are not part of the approval. All transaction
// bytes, including every placeholder witness, are included.
export function approvalDigest(value: object) {
  return sha256(
    'offckb.contract/1\n' +
      JSON.stringify(value, (_, v) => {
        if (!v || typeof v !== 'object' || Array.isArray(v)) return v;
        return Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, v[k]]),
        );
      }),
  );
}

export function isPublicAccount(lock: ccc.Script) {
  return [...accounts, ckbDevnetMinerAccount].some((a) => a.lockScript.args.toLowerCase() === lock.args.toLowerCase());
}

export function prefix(network: Network) {
  return network === Network.mainnet ? 'ckb' : 'ckt';
}

export async function addressForKey(network: Network, raw: string) {
  const { secp256k1 } = await import('@noble/curves/secp256k1.js');
  const pubkey = secp256k1.getPublicKey(ccc.bytesFrom(normalizePrivKey(raw)), true);
  const args = ccc.hashCkb(pubkey).slice(0, 42);
  return new ccc.Address(ccc.Script.from({ ...deployerAccount.lockScript, args }), prefix(network)).toString();
}

export async function ownerAddress(network: Network, from?: string, previous?: ccc.Script) {
  const main = network === Network.mainnet;
  const lock = from
    ? (await ccc.Address.fromString(from, main ? new ccc.ClientPublicMainnet() : new ccc.ClientPublicTestnet())).script
    : (previous ?? (network === Network.devnet ? ccc.Script.from(deployerAccount.lockScript) : undefined));
  if (!lock) throw new Error('Specify --from <funding-address> for a public network deployment.');
  if (previous && !lock.eq(previous)) throw new Error('The funding account must match the existing control lock.');
  if (main && isPublicAccount(lock)) throw new Error('Mainnet refuses built-in public accounts.');
  return new ccc.Address(lock, prefix(network));
}
