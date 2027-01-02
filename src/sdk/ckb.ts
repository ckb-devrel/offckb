// this is a rewrite for util/ckb.ts
// to replace lumos with ccc

import { ccc, ClientPublicMainnet, ClientPublicTestnet, OutPointLike, Script } from '@ckb-ccc/core';
import { isValidNetworkString, normalizePrivKey, validateUdtAmount, validateUdtTypeArgs } from '../util/validator';
import { networks } from './network';
import { buildDevnetCCCClient, getDevnetSystemScriptsFromListHashes } from '../scripts/private';
import { MAINNET_SYSTEM_SCRIPTS, TESTNET_SYSTEM_SCRIPTS } from '../scripts/public';
import { SystemScriptsRecord } from '../scripts/type';
import { Migration } from '../deploy/migration';
import { Network, HexNumber, HexString, UdtKind } from '../type/base';

export { UdtKind } from '../type/base';
import { logger } from '../util/logger';
import { findMainnetForkRpc } from '../util/fork-safety';

const DEFAULT_UDT_SCAN_MAX_CELLS = 1000;
const DEFAULT_UDT_DESTROY_MAX_INPUT_CELLS = 100;

interface UdtScriptInfo {
  codeHash: HexString;
  hashType: string;
  cellDeps: ccc.CellDepInfoLike[];
}

const CELLBASE_INPUT_TX_HASH = `0x${'00'.repeat(32)}`;

export class CKBProps {
  network?: Network;
  feeRate?: number;
  isEnableProxyRpc?: boolean;
  onBroadcast?: (txHash: HexString) => void;
}

export interface DeploymentResult {
  txHash: HexString;
  tx: ccc.Transaction;
  scriptOutputCellIndex: number; // output cell index number of the deployed script
  isTypeId: boolean;
  typeId?: Script;
}

export interface TransferOption {
  privateKey: HexString;
  toAddress: string;
  amountInCKB: HexNumber;
  rejectInputsAtOrBeforeBlock?: bigint;
}

export type TransferAllOption = Pick<TransferOption, 'privateKey' | 'toAddress' | 'rejectInputsAtOrBeforeBlock'>;

export interface UdtTransferOption {
  privateKey: HexString;
  toAddress: string;
  amount: HexNumber;
  udtType: ccc.Script;
  kind: UdtKind;
  rejectInputsAtOrBeforeBlock?: bigint;
}

export interface UdtIssueOption {
  privateKey: HexString;
  kind: UdtKind;
  amount: HexNumber;
  typeArgs?: HexString;
  toAddress?: string;
  rejectInputsAtOrBeforeBlock?: bigint;
}

export interface UdtIssueResult {
  txHash: HexString;
  typeArgs: HexString;
  receiver: string;
}

export interface UdtDestroyOption {
  privateKey: HexString;
  kind: UdtKind;
  typeArgs: HexString;
  amount: HexNumber;
  rejectInputsAtOrBeforeBlock?: bigint;
}

export interface UdtBalanceInfo {
  kind: UdtKind;
  codeHash: HexString;
  hashType: string;
  args: HexString;
  balance: string;
}

function readUdtBalance(outputData: string | ccc.HexLike): bigint | null {
  try {
    return BigInt(ccc.udtBalanceFrom(outputData));
  } catch {
    return null;
  }
}

export class CKB {
  public network: Network;
  public feeRate: number;
  public isEnableProxyRpc: boolean;
  private client: ClientPublicTestnet | ClientPublicMainnet;

  private readonly onBroadcast?: CKBProps['onBroadcast'];

  constructor({ network = Network.devnet, feeRate = 1000, isEnableProxyRpc = true, onBroadcast }: CKBProps) {
    this.onBroadcast = onBroadcast;
    if (!isValidNetworkString(network)) {
      throw new Error('invalid network option');
    }

    this.network = network;
    this.feeRate = feeRate;
    this.isEnableProxyRpc = isEnableProxyRpc;

    if (isEnableProxyRpc === true) {
      this.client =
        network === 'mainnet'
          ? new ccc.ClientPublicMainnet({ url: networks.mainnet.proxy_rpc_url, fallbacks: [networks.mainnet.rpc_url] }) // we keep the fallbacks in case the proxy rpc is not started
          : network === 'testnet'
            ? new ccc.ClientPublicTestnet({
                url: networks.testnet.proxy_rpc_url,
                fallbacks: [networks.testnet.rpc_url],
              }) // we keep the fallbacks in case the proxy rpc is not started
            : buildDevnetCCCClient(networks.devnet.proxy_rpc_url, [networks.devnet.rpc_url]);
    } else {
      this.client =
        network === 'mainnet'
          ? new ccc.ClientPublicMainnet({
              url: networks.mainnet.rpc_url,
              fallbacks: [],
            }) // pass it to avoid using websocket and fallback RPCs
          : network === 'testnet'
            ? new ccc.ClientPublicTestnet({
                url: networks.testnet.rpc_url,
                fallbacks: [],
              }) // pass it to avoid using websocket and fallback RPCs
            : buildDevnetCCCClient(networks.devnet.rpc_url);
    }
    this.observeBroadcast(this.client);
  }

  // CCC signs and checks the fee before entering this transport method.
  // Decorate only clients created by this SDK instance, including pinned fork RPCs.
  private observeBroadcast(client: ccc.Client) {
    const notify = this.onBroadcast;
    if (!notify) return;
    const send = client.sendTransactionNoCache;
    client.sendTransactionNoCache = (tx, validator) => {
      notify(ccc.Transaction.from(tx).hash());
      return send.call(client, tx, validator);
    };
  }

  buildSigner(privateKey: HexString, client: ccc.Client = this.client) {
    const normalizedKey = normalizePrivKey(privateKey);
    const signer = new ccc.SignerCkbPrivateKey(client, normalizedKey);
    return signer;
  }

  async buildSecp256k1Address(privateKey: HexString) {
    const signer = this.buildSigner(privateKey);
    const address = await signer.getAddressObjSecp256k1();
    return address.toString();
  }

  async confirmedLiveCell(outPoint: OutPointLike) {
    const point = ccc.OutPoint.from(outPoint);
    const result = await this.client.getTransactionNoCache(point.txHash);
    if (result?.status !== 'committed' || result.transaction.hash() !== point.txHash) return;
    const index = Number(point.index);
    const output = result.transaction.outputs[index];
    const data = result.transaction.outputsData[index];
    if (!output || data === undefined) return;
    const cell = await this.client.getCellLiveNoCache(point, true, true);
    if (!cell || !cell.outPoint.eq(point) || !cell.cellOutput.eq(output) || cell.outputData !== data) return;
    return cell;
  }

  async waitForTxConfirm(txHash: HexString, timeout: number = 60000) {
    const query = async () => {
      const res = await this.client.getTransactionNoCache(txHash);
      if (res && res.status === 'committed') {
        return true;
      } else {
        return false;
      }
    };
    return waitFor(query, timeout, 5000);
  }

  async waitForBlocksBy(interval: number) {
    if (interval < 0) throw new Error('interval must be number >= 0');

    const timeout = interval * 50000; // block interval is 18 secs, we set limit to 30s
    const tip = await this.client.getTip();
    const blockNum = tip + BigInt(interval);
    const query = async () => {
      const res = await this.client.getBlockByNumber(blockNum);
      if (res) {
        return true;
      } else {
        return false;
      }
    };
    return waitFor(query, timeout, 5000);
  }

  async balance(address: string): Promise<string> {
    const lock = (await ccc.Address.fromString(address, this.client)).script;
    const balanceInShannon = await this.client.getBalanceSingle(lock);
    const balanceInCKB = ccc.fixedPointToString(balanceInShannon);
    return balanceInCKB;
  }

  async transfer({
    privateKey,
    toAddress,
    amountInCKB,
    rejectInputsAtOrBeforeBlock,
  }: TransferOption): Promise<HexString> {
    const signer = this.buildSigner(privateKey);
    const to = await ccc.Address.fromString(toAddress, this.client);
    const tx = ccc.Transaction.from({
      outputs: [
        {
          capacity: ccc.fixedPointFrom(amountInCKB),
          lock: to.script,
        },
      ],
    });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, this.feeRate);
    const txHash = await this.signAndSend(tx, signer, privateKey, rejectInputsAtOrBeforeBlock);
    return txHash;
  }

  async transferAll({ privateKey, toAddress, rejectInputsAtOrBeforeBlock }: TransferAllOption): Promise<HexString> {
    const signer = this.buildSigner(privateKey);
    const to = await ccc.Address.fromString(toAddress, this.client);
    const balanceInCKB = await this.balance((await signer.getRecommendedAddressObj()).toString());

    // leave 0.001 ckb for tx fee
    const amountInCKB = ccc.fixedPointFrom(balanceInCKB) - ccc.fixedPointFrom(0.001);
    const tx = ccc.Transaction.from({
      outputs: [
        {
          capacity: ccc.fixedPointFrom(amountInCKB),
          lock: to.script,
        },
      ],
    });
    await tx.completeInputsByCapacity(signer);
    const txHash = await this.signAndSend(tx, signer, privateKey, rejectInputsAtOrBeforeBlock);
    return txHash;
  }

  private getSystemScripts(): SystemScriptsRecord {
    if (this.network === Network.mainnet) {
      return MAINNET_SYSTEM_SCRIPTS;
    }
    if (this.network === Network.testnet) {
      return TESTNET_SYSTEM_SCRIPTS;
    }
    const scripts = getDevnetSystemScriptsFromListHashes();
    if (!scripts) {
      throw new Error(`Failed to load devnet system scripts`);
    }
    return scripts;
  }

  async buildUdtTypeScript(kind: UdtKind, args: HexString): Promise<ccc.Script> {
    if (kind === 'xudt') {
      return ccc.Script.fromKnownScript(this.client, ccc.KnownScript.XUdt, args);
    }

    const scriptInfo = await this.getUdtScriptInfo(kind);
    return ccc.Script.from({
      codeHash: scriptInfo.codeHash,
      hashType: scriptInfo.hashType,
      args,
    });
  }

  private async getUdtScriptInfo(kind: UdtKind): Promise<UdtScriptInfo> {
    if (kind === 'xudt') {
      return this.client.getKnownScript(ccc.KnownScript.XUdt);
    }

    const systemScripts = this.getSystemScripts();
    const sudtScript = systemScripts.sudt?.script;
    if (!sudtScript) {
      throw new Error(`SUDT script not found on ${this.network}`);
    }
    return sudtScript;
  }

  async detectUdtBalances(
    address: string,
    { maxCells = DEFAULT_UDT_SCAN_MAX_CELLS }: { maxCells?: number } = {},
  ): Promise<UdtBalanceInfo[]> {
    const lock = (await ccc.Address.fromString(address, this.client)).script;

    const sudtScriptInfo = await this.getUdtScriptInfo('sudt').catch(() => null);
    const xudtScriptInfo = await this.getUdtScriptInfo('xudt').catch(() => null);

    const balances = new Map<
      string,
      { kind: UdtKind; codeHash: HexString; hashType: string; args: HexString; balance: bigint }
    >();

    // Each kind gets its own scan budget: if the SUDT scan alone reached
    // maxCells, a shared counter would silently drop every XUDT balance.
    const scan = async (scriptInfo: UdtScriptInfo, kind: UdtKind) => {
      let scanned = 0;
      for await (const cell of this.client.findCells(
        {
          script: {
            codeHash: scriptInfo.codeHash,
            hashType: scriptInfo.hashType,
            args: '0x',
          },
          scriptType: 'type',
          scriptSearchMode: 'prefix',
          filter: { script: lock },
          withData: true,
        },
        'asc',
      )) {
        if (scanned >= maxCells) {
          logger.warn(`UDT balance scan stopped after ${maxCells} cells; balances may be incomplete`);
          break;
        }
        scanned++;

        const type = cell.cellOutput.type;
        if (!type) {
          continue;
        }

        const cellBalance = readUdtBalance(cell.outputData);
        if (cellBalance == null) {
          logger.debug(`Skipping corrupted UDT cell ${cell.outPoint?.txHash}:${cell.outPoint?.index}`);
          continue;
        }

        const key = `${kind}:${type.codeHash}:${type.hashType}:${type.args}`;
        const entry = balances.get(key);
        if (entry) {
          entry.balance += cellBalance;
        } else {
          balances.set(key, {
            kind,
            codeHash: type.codeHash as HexString,
            hashType: String(type.hashType),
            args: type.args as HexString,
            balance: cellBalance,
          });
        }
      }
    };

    if (sudtScriptInfo) {
      await scan(sudtScriptInfo, 'sudt');
    }
    if (xudtScriptInfo) {
      await scan(xudtScriptInfo, 'xudt');
    }

    return Array.from(balances.values()).map((item) => ({
      ...item,
      balance: item.balance.toString(),
    }));
  }

  async udtBalance(
    address: string,
    udtType: ccc.Script,
    { maxCells = DEFAULT_UDT_SCAN_MAX_CELLS }: { maxCells?: number } = {},
  ): Promise<string> {
    const lock = (await ccc.Address.fromString(address, this.client)).script;
    let balance = BigInt(0);
    let scanned = 0;
    for await (const cell of this.client.findCellsByLock(lock, udtType, true)) {
      scanned++;
      if (scanned > maxCells) {
        logger.warn(`UDT balance scan stopped after ${maxCells} cells; balances may be incomplete`);
        break;
      }
      const cellBalance = readUdtBalance(cell.outputData);
      if (cellBalance != null) {
        balance += cellBalance;
      }
    }
    return balance.toString();
  }

  async udtTransfer({
    privateKey,
    toAddress,
    amount,
    udtType,
    kind,
    rejectInputsAtOrBeforeBlock,
  }: UdtTransferOption): Promise<HexString> {
    const signer = this.buildSigner(privateKey);
    const to = await ccc.Address.fromString(toAddress, this.client);
    const amountBigInt = validateUdtAmount(amount);

    const outputsData = [ccc.hexFrom(ccc.numToBytes(amountBigInt, 16))];
    const tx = ccc.Transaction.from({
      outputs: [
        {
          lock: to.script,
          type: udtType,
          capacity: ccc.fixedPointFrom(0),
        },
      ],
      outputsData,
    });

    const scriptInfo = await this.getUdtScriptInfo(kind);
    tx.addCellDeps(scriptInfo.cellDeps.map((dep) => dep.cellDep));

    await tx.completeInputsByUdt(signer, udtType);

    const inputsUdtBalance = await tx.getInputsUdtBalance(this.client, udtType);
    const outputsUdtBalance = tx.getOutputsUdtBalance(udtType);
    const changeAmount = inputsUdtBalance - outputsUdtBalance;
    if (changeAmount > BigInt(0)) {
      const from = await signer.getAddressObjSecp256k1();
      tx.outputs.push(
        ccc.CellOutput.from(
          {
            lock: from.script,
            type: udtType,
            capacity: ccc.fixedPointFrom(0),
          },
          ccc.hexFrom(ccc.numToBytes(changeAmount, 16)),
        ),
      );
      tx.outputsData.push(ccc.hexFrom(ccc.numToBytes(changeAmount, 16)));
    }

    await tx.completeFeeBy(signer, this.feeRate);
    const txHash = await this.signAndSend(tx, signer, privateKey, rejectInputsAtOrBeforeBlock);
    return txHash;
  }

  /**
   * On a Mainnet fork (when a fork boundary is given), every transaction goes through one RPC
   * URL that was just checked to be a fork. The usual client is not used for this, because it
   * may switch to its fallback URL on any request.
   */
  private async signAndSend(
    tx: ccc.Transaction,
    signer: ccc.Signer,
    privateKey: HexString,
    rejectInputsAtOrBeforeBlock?: bigint,
  ): Promise<HexString> {
    if (rejectInputsAtOrBeforeBlock == null) return signer.sendTransaction(tx);

    const { proxy_rpc_url, rpc_url } = networks.devnet;
    const url = await findMainnetForkRpc(this.isEnableProxyRpc ? [proxy_rpc_url, rpc_url] : [rpc_url]);
    // Share the cache, so that the usual client does not select the spent cells again.
    const client = buildDevnetCCCClient(url, [], this.client.cache);
    await this.assertInputsCreatedAfter(client, tx, rejectInputsAtOrBeforeBlock);
    this.observeBroadcast(client);
    return this.buildSigner(privateKey, client).sendTransaction(tx);
  }

  /**
   * CKB transactions carry no chain id, so a transaction signed on a Mainnet fork may
   * also be valid on Mainnet if all of its inputs can exist there. An input can exist there
   * if it was copied, or if the transaction that created it can itself be replayed. This
   * only looks at where inputs come from, not at everything that decides validity.
   */
  private async assertInputsCreatedAfter(client: ccc.Client, tx: ccc.Transaction, blockNumber: bigint): Promise<void> {
    for (const input of tx.inputs) {
      const outPoint = input.previousOutput;
      const origin = await client.getTransactionNoCache(outPoint.txHash);
      if (origin?.blockNumber == null) {
        throw new Error(
          `Refusing to sign: could not verify the origin block of input ${outPoint.txHash}:${outPoint.index}.`,
        );
      }
      if (origin.blockNumber <= blockNumber) {
        throw new Error(
          `Refusing to sign: input ${outPoint.txHash}:${outPoint.index} was created at block ${origin.blockNumber}, ` +
            `at or before the Mainnet fork boundary ${blockNumber}.`,
        );
      }
      if (!(await this.dependsOnForkMinedCell(client, origin.transaction, blockNumber))) {
        throw new Error(
          `Refusing to sign: input ${outPoint.txHash}:${outPoint.index} was created on the fork, but only from cells ` +
            'copied from Mainnet, so the transactions that lead to it could be replayed there.',
        );
      }
    }
  }

  // A single cell mined on the fork anywhere in its history is enough: that cell does
  // not exist on Mainnet, so the transaction cannot be replayed there.
  private async dependsOnForkMinedCell(
    client: ccc.Client,
    tx: ccc.Transaction,
    forkBlockNumber: bigint,
  ): Promise<boolean> {
    const pending = [tx];
    const visited = new Set<string>();
    for (let current = pending.pop(); current; current = pending.pop()) {
      for (const { previousOutput } of current.inputs) {
        if (previousOutput.txHash === CELLBASE_INPUT_TX_HASH) return true;
        if (visited.has(previousOutput.txHash)) continue;
        visited.add(previousOutput.txHash);

        const parent = await client.getTransactionNoCache(previousOutput.txHash);
        if (parent?.blockNumber == null) {
          throw new Error(
            `Refusing to sign: could not verify the origin block of transaction ${previousOutput.txHash}.`,
          );
        }
        if (parent.blockNumber > forkBlockNumber) pending.push(parent.transaction);
      }
    }
    return false;
  }

  async udtIssue({
    privateKey,
    kind,
    amount,
    typeArgs,
    toAddress,
    rejectInputsAtOrBeforeBlock,
  }: UdtIssueOption): Promise<UdtIssueResult> {
    const signer = this.buildSigner(privateKey);
    const signerAddress = await signer.getAddressObjSecp256k1();
    const to = toAddress ? await ccc.Address.fromString(toAddress, this.client) : signerAddress;
    const amountBigInt = validateUdtAmount(amount);

    let resolvedTypeArgs: HexString;
    if (kind === 'sudt') {
      if (typeArgs) {
        logger.warn('SUDT type args are derived from the issuer lock hash; --type-args is ignored');
      }
      const issuerLockHash = signerAddress.script.hash();
      resolvedTypeArgs = issuerLockHash as HexString;
    } else {
      if (typeArgs) {
        resolvedTypeArgs = validateUdtTypeArgs(kind, typeArgs);
      } else {
        const issuerLockHash = signerAddress.script.hash();
        resolvedTypeArgs = issuerLockHash as HexString;
      }
    }

    const udtType = await this.buildUdtTypeScript(kind, resolvedTypeArgs);

    const outputsData = [ccc.hexFrom(ccc.numToBytes(amountBigInt, 16))];
    const tx = ccc.Transaction.from({
      outputs: [
        {
          lock: to.script,
          type: udtType,
          capacity: ccc.fixedPointFrom(0),
        },
      ],
      outputsData,
    });

    const scriptInfo = await this.getUdtScriptInfo(kind);
    tx.addCellDeps(scriptInfo.cellDeps.map((dep) => dep.cellDep));

    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, this.feeRate);
    const txHash = await this.signAndSend(tx, signer, privateKey, rejectInputsAtOrBeforeBlock);
    return { txHash, typeArgs: resolvedTypeArgs, receiver: to.toString() };
  }

  async udtDestroy(
    { privateKey, kind, typeArgs, amount, rejectInputsAtOrBeforeBlock }: UdtDestroyOption,
    { maxInputCells = DEFAULT_UDT_DESTROY_MAX_INPUT_CELLS }: { maxInputCells?: number } = {},
  ): Promise<HexString> {
    const signer = this.buildSigner(privateKey);
    const from = await signer.getAddressObjSecp256k1();
    const validatedTypeArgs = validateUdtTypeArgs(kind, typeArgs);
    const udtType = await this.buildUdtTypeScript(kind, validatedTypeArgs);
    const destroyAmount = validateUdtAmount(amount);

    const cells: ccc.Cell[] = [];
    let totalBalance = BigInt(0);
    for await (const cell of this.client.findCellsByLock(from.script, udtType, true)) {
      if (cells.length >= maxInputCells) {
        throw new Error(`Too many UDT cells to destroy (limit: ${maxInputCells}); split into smaller operations`);
      }
      const cellBalance = readUdtBalance(cell.outputData);
      if (cellBalance == null) {
        continue;
      }
      cells.push(cell);
      totalBalance += cellBalance;
    }

    if (totalBalance < destroyAmount) {
      throw new Error(`Insufficient UDT balance: ${totalBalance} < ${destroyAmount}`);
    }

    const tx = ccc.Transaction.from({});
    for (const cell of cells) {
      tx.addInput({ previousOutput: cell.outPoint });
    }

    // A full-balance destroy is valid for SUDT and plain xUDT (no extensions):
    // remaining is 0 and the zero-balance type cell below is still emitted.
    const remaining = totalBalance - destroyAmount;
    tx.addOutput(
      ccc.CellOutput.from(
        {
          lock: from.script,
          type: udtType,
          capacity: ccc.fixedPointFrom(0),
        },
        ccc.hexFrom(ccc.numToBytes(remaining, 16)),
      ),
      ccc.hexFrom(ccc.numToBytes(remaining, 16)),
    );

    const scriptInfo = await this.getUdtScriptInfo(kind);
    tx.addCellDeps(scriptInfo.cellDeps.map((dep) => dep.cellDep));

    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, this.feeRate);
    const txHash = await this.signAndSend(tx, signer, privateKey, rejectInputsAtOrBeforeBlock);
    return txHash;
  }

  async deployScript(
    scriptBinBytes: Uint8Array,
    privateKey: string,
    rejectInputsAtOrBeforeBlock?: bigint,
  ): Promise<DeploymentResult> {
    const signer = this.buildSigner(privateKey);
    const signerSecp256k1Address = await signer.getAddressObjSecp256k1();
    const tx = ccc.Transaction.from({
      outputs: [
        {
          lock: signerSecp256k1Address.script,
        },
      ],
      outputsData: [scriptBinBytes],
    });
    await tx.completeInputsByCapacity(signer);
    await tx.completeFeeBy(signer, this.feeRate);
    const txHash = await this.signAndSend(tx, signer, privateKey, rejectInputsAtOrBeforeBlock);
    return { txHash, tx, scriptOutputCellIndex: 0, isTypeId: false };
  }

  async deployNewTypeIDScript(
    scriptBinBytes: Uint8Array,
    privateKey: string,
    rejectInputsAtOrBeforeBlock?: bigint,
  ): Promise<DeploymentResult> {
    const signer = this.buildSigner(privateKey);
    const signerSecp256k1Address = await signer.getAddressObjSecp256k1();
    const typeIdTx = ccc.Transaction.from({
      outputs: [
        {
          lock: signerSecp256k1Address.script,
          type: await ccc.Script.fromKnownScript(this.client, ccc.KnownScript.TypeId, '00'.repeat(32)),
        },
      ],
      outputsData: [scriptBinBytes],
    });
    await typeIdTx.completeInputsByCapacity(signer);
    if (!typeIdTx.outputs[0].type) {
      throw new Error('Unexpected disappeared output');
    }
    typeIdTx.outputs[0].type.args = ccc.hashTypeId(typeIdTx.inputs[0], 0);
    await typeIdTx.completeFeeBy(signer, this.feeRate);
    const txHash = await this.signAndSend(typeIdTx, signer, privateKey, rejectInputsAtOrBeforeBlock);
    return { txHash, tx: typeIdTx, scriptOutputCellIndex: 0, isTypeId: true, typeId: typeIdTx.outputs[0].type };
  }

  async upgradeTypeIdScript(
    baseFolder: string,
    scriptName: string,
    newScriptBinBytes: Uint8Array,
    privateKey: HexString,
    rejectInputsAtOrBeforeBlock?: bigint,
  ): Promise<DeploymentResult> {
    const deploymentReceipt = Migration.find(baseFolder, scriptName, this.network);
    if (deploymentReceipt == null) throw new Error("no migration file, can't be updated.");
    const outpoint: OutPointLike = {
      txHash: deploymentReceipt.cellRecipes[0].txHash,
      index: deploymentReceipt.cellRecipes[0].index,
    };
    const typeId = deploymentReceipt.cellRecipes[0].typeId;
    if (typeId == null) throw new Error("type id in migration file is null, can't be updated.");

    logger.info(`Existing Type-ID found:
- Type ID: ${typeId}
(Upgrade keeps the same type-id by consuming the old code Cell and creating a new one.)
`);
    const cell = await this.client.getCell(outpoint);
    if (cell == null) {
      throw new Error('type id cell not found!');
    }

    const typeIdArgs = cell.cellOutput.type?.args;
    if (typeIdArgs == null) {
      throw new Error("type id args is null, can't be updated");
    }
    const typeIdFromLiveCell = ccc.Script.from(cell.cellOutput.type!).hash();

    if (typeId !== typeIdFromLiveCell) {
      throw new Error(
        `type id not matched! migration file type id: ${typeId}, live cell type id: ${typeIdFromLiveCell}`,
      );
    }

    const cellInput = ccc.CellInput.from({ previousOutput: cell.outPoint, since: 0 });
    const signer = this.buildSigner(privateKey);
    const signerSecp256k1Address = await signer.getAddressObjSecp256k1();
    const typeIdTx = ccc.Transaction.from({
      inputs: [cellInput],
      outputs: [
        {
          lock: signerSecp256k1Address.script,
          type: await ccc.Script.fromKnownScript(this.client, ccc.KnownScript.TypeId, '00'.repeat(32)),
        },
      ],
      outputsData: [newScriptBinBytes],
    });
    await typeIdTx.completeInputsByCapacity(signer);
    if (!typeIdTx.outputs[0].type) {
      throw new Error('Unexpected disappeared output');
    }
    typeIdTx.outputs[0].type.args = typeIdArgs as `0x{string}`;
    await typeIdTx.completeFeeBy(signer, this.feeRate);
    const txHash = await this.signAndSend(typeIdTx, signer, privateKey, rejectInputsAtOrBeforeBlock);
    return { txHash, tx: typeIdTx, scriptOutputCellIndex: 0, isTypeId: true, typeId: typeIdTx.outputs[0].type };
  }
}

async function waitFor(query: () => Promise<boolean>, timeout: number, interval: number): Promise<void> {
  const startTime = Date.now();

  while (true) {
    if (Date.now() - startTime > timeout) {
      throw new Error('Operation timed out');
    }

    try {
      const result = await query();
      if (result) break;
    } catch (error: unknown) {
      logger.debug((error as Error).message);
    }
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
}
