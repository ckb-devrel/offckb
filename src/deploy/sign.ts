import fs from 'node:fs';
import path from 'node:path';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as rpc } from '@ckb-ccc/core/advanced';
import { callJsonRpc } from '../util/json-rpc';
import { Network } from '../type/base';
import { MAX_DEPLOY_ARTIFACT_BYTES } from './artifacts';
import { DeployChain } from './chain';
import { DeployTool } from './ckb-cli';
import { approvalDigest, safeName } from './identity';
import { Plan, prepareContract } from './prepare';

export function loadJson(file: string) {
  const stat = fs.statSync(file);
  if (!stat.isFile() || stat.size > 16 * 1024 * 1024) throw new Error('Expected a JSON file of at most 16 MiB');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function assertApproved(plan: Plan, approve?: string) {
  const { approvalDigest: digest, ...body } = plan;
  if (!approve || digest !== approve || approvalDigest(body) !== approve)
    throw new Error('Approval digest mismatch. Review the complete plan again.');
}

function unsignedInfo(plan: Plan) {
  const cell_tx = {
    ...plan.transaction,
    outputs: plan.transaction.outputs.map((o) => ({ ...o, type: o.type ?? null })),
  };
  return { cell_tx, cell_tx_signatures: {}, dep_group_tx: null, dep_group_tx_signatures: {} };
}

// Rebuild every displayed field from the unsigned transaction and the selected
// chain. Neither the copied summary nor the digest provided in the file is trusted.
export async function validatePlan(chain: DeployChain, plan: Plan) {
  if (
    plan?.status !== 'prepared' ||
    plan.network !== chain.network ||
    plan.genesisHash !== chain.genesisHash ||
    plan.instanceHash !== chain.instanceHash ||
    plan.plugin?.version !== '2.0.0' ||
    !/^[a-f0-9]{64}$/.test(plan.plugin.binarySha256)
  )
    throw new Error('Not a prepared plan for this chain, instance and plugin version.');
  assertApproved(plan, plan.approvalDigest);
  if (plan.action !== (plan.previous ? 'upgrade' : 'deploy') || (plan.previous && !plan.typeId))
    throw new Error('Invalid deployment action');
  const file = plan.artifact.file;
  if (typeof file !== 'string' || !file || path.isAbsolute(file) || /^[A-Za-z]:|[\\\x00-\x1f]/.test(file))
    throw new Error('Invalid relative artifact path');
  const bytes = Buffer.from(ccc.bytesFrom(plan.transaction.outputs_data[0]));
  if (!bytes.length || bytes.length > MAX_DEPLOY_ARTIFACT_BYTES) throw new Error('Invalid artifact size');
  const previous = plan.previous;
  const expected = await prepareContract(
    {
      ...chain,
      identity: plan.plugin,
      directory: '',
      generate: async () => {
        throw new Error('Unexpected generation');
      },
    },
    {
      id: safeName(plan.contractId),
      name: safeName(plan.name),
      file,
      bytes,
      action: plan.action,
      typeId: !!plan.typeId,
      from: plan.fromAddress,
      receipt: previous
        ? {
            name: plan.name,
            tx_hash: previous.outPoint.tx_hash,
            index: Number(previous.outPoint.index),
            data_hash: previous.dataHash,
            type_id: previous.typeId,
            occupied_capacity: 0,
          }
        : undefined,
    },
    unsignedInfo(plan),
  );
  if (expected.status !== 'prepared' || expected.approvalDigest !== plan.approvalDigest)
    throw new Error('Plan does not match its transaction or live inputs.');
  return expected;
}

export interface Signature {
  approvalDigest: string;
  signature: string;
}

// Only one secp256k1-blake160 group is accepted by verifyPrepared. Reconstruct
// the exact witness from its checked placeholder and a detached signature.
export async function assemble(plan: Plan, signed: Signature) {
  if (
    signed?.approvalDigest !== plan.approvalDigest ||
    !/^0x[0-9a-f]{130}$/.test(signed?.signature) ||
    Object.keys(signed).length !== 2
  )
    throw new Error('Expected one detached signature for this approval digest.');
  const tx = rpc.transactionTo(plan.transaction);
  const hash = new ccc.HasherCkb();
  hash.update(tx.hash());
  for (const w of tx.witnesses) ccc.Transaction.hashWitnessToHasher(w, hash);
  const message = ccc.bytesFrom(hash.digest());
  const signature = ccc.bytesFrom(signed.signature);
  const { secp256k1 } = await import('@noble/curves/secp256k1.js');
  const recovered = ccc.bytesConcat(signature.slice(64), signature.slice(0, 64));
  const pubkey = secp256k1.recoverPublicKey(recovered, message, { prehash: false });
  if (
    ccc.hashCkb(pubkey).slice(0, 42) !== plan.controlLock.args ||
    !secp256k1.verify(signature.slice(0, 64), message, pubkey, { prehash: false })
  )
    throw new Error('Signature does not authorize this transaction and control lock.');
  const witness = ccc.WitnessArgs.fromBytes(tx.witnesses[0]);
  witness.lock = ccc.hexFrom(signature);
  tx.setWitnessArgsAt(0, witness);
  return rpc.transactionFrom(tx);
}

export async function signPlan(tool: DeployTool, plan: Plan, key: Parameters<DeployTool['sign']>[1]) {
  await tool.verify();
  await validatePlan(tool, plan);
  if (tool.network === Network.mainnet && !('file' in key))
    throw new Error('Mainnet requires a separate signing key file.');
  const used_input_txs: Record<string, unknown> = {};
  let size = 0;
  for (const { previous_output: point } of plan.transaction.inputs) {
    if (used_input_txs[point.tx_hash]) continue;
    const source = (await callJsonRpc(tool.rpcUrl, 'get_transaction', [point.tx_hash]))?.transaction;
    if (!source || rpc.transactionTo(source).hash() !== point.tx_hash)
      throw new Error('Missing or inconsistent previous transaction for signing.');
    const raw = rpc.transactionFrom(rpc.transactionTo(source));
    size += JSON.stringify(raw).length;
    if (size > 12 * 1024 * 1024) throw new Error('Signing package exceeds the input transaction limit.');
    used_input_txs[point.tx_hash] = raw;
  }
  const info = {
    ...unsignedInfo(plan),
    deployment: { lock: plan.controlLock, cells: [] },
    last_recipe: null,
    new_recipe: { cell_recipes: [], dep_group_recipes: [] },
    used_input_txs,
    cell_changes: [],
    dep_group_changes: [],
  };
  const signed = (await tool.sign(info, key)) as typeof info & { cell_tx_signatures: Record<string, string[]> };
  const signatures = Object.values(signed.cell_tx_signatures).flat();
  if (
    approvalDigest(signed.cell_tx) !== approvalDigest(info.cell_tx) ||
    signed.dep_group_tx !== null ||
    Object.keys(signed.dep_group_tx_signatures).length ||
    signatures.length !== 1
  )
    throw new Error('Signer changed transaction bytes or returned unexpected signatures.');
  const result = { approvalDigest: plan.approvalDigest, signature: signatures[0] };
  await assemble(plan, result);
  return result;
}

export async function checkSubmission(chain: DeployChain, plan: Plan, signature: Signature) {
  await chain.verify();
  await validatePlan(chain, plan);
  const tx = await assemble(plan, signature);
  if (Buffer.byteLength(JSON.stringify(tx)) > 2 * 1024 * 1024) throw new Error('Deployment transaction exceeds 2 MiB');
  const result = await callJsonRpc(chain.rpcUrl, 'dry_run_transaction', [tx]);
  if (!/^0x[0-9a-f]+$/.test(result?.cycles) || BigInt(result.cycles) === BigInt(0))
    throw new Error('Transaction dry run failed.');
  await chain.verify();
  return tx;
}
