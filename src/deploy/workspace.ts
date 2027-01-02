import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import toml from '@iarna/toml';
import { ccc } from '@ckb-ccc/core';
import { JsonRpcTransformers as rpc } from '@ckb-ccc/core/advanced';
import { BatchFailure } from './results';
import { logger } from '../util/logger';
import { Network } from '../type/base';
import { NetworkMyScripts } from '../scripts/type';
import { getScriptInfoFrom } from '../scripts/util';
import { isProcessAlive } from '../util/daemon';
import { safeName, sha256 } from './identity';
import {
  deploymentRecipeFromJson,
  getFormattedMigrationDate,
  getNewestMigrationFile,
  compareMigrationFiles,
  migrationFiles,
  migrationTimestamp,
} from './migration';
import { DeploymentToml, deploymentToml, tryRealpathNative, deploymentArtifactPath } from './toml';
import { Plan, Receipt, ReceiptIdentity, readReceipt, sameReceipt } from './prepare';
import { Signature } from './sign';

export interface Version {
  receipt: Receipt;
  lock: Plan['controlLock'];
  blockHash: string;
  height: string;
  file: string;
  migration: string;
  approvalDigest?: string;
  inclusion?: 'superseded' | 'conflicted';
  archived?: boolean;
  archiveDirectory?: string;
}
export interface Submission {
  plan: Plan;
  signature: Signature;
  attempts: number;
  // null records an absent file. Older pending packages had no snapshot.
  priorTomlSha256?: string | null;
}

export interface RecordEntry {
  network: Network;
  genesisHash: string;
  instanceHash: string;
  id: string;
  exportKey: string;
  managed: boolean;
  file: string;
  versions: Version[];
  pending?: Submission;
  // Private recovery packages must stay out of public versions and status.
  replay?: Submission;
  previousReplays?: Record<string, string | Submission>;
  // A rollback may expose a predecessor now owned by another contract.
  // Its ownership stays withdrawn independently of subsequent liveness changes.
  ownershipWithdrawn?: boolean;
  artifactWithdrawn?: boolean;
  previousTomlSha256?: string;
  // Store the verified external transaction without witnesses so that later
  // conflict evidence can be checked against the exact imported hash.
  importedTransactions?: Record<string, string | Plan['transaction']>;
  conflicts?: {
    txHash: string;
    approvalDigest: string;
    attempts: number;
    conflictingTx: string;
    blockHash: string;
    rolledBack?: Version;
    ancestor?: { txHash: string; approvalDigest: string };
  }[];
  archivePending?: boolean;
  unavailable?: string;
}
interface Journal {
  schema: 1;
  generation: number;
  contracts: RecordEntry[];
  // Unmanaged exports survive interrupted repair here. While a network is in
  // this map its entire public projection stays empty until all reads succeed.
  unverified?: Partial<NetworkMyScripts>;
  restoreSources?: string[];
  withdrawn?: Partial<NetworkMyScripts>;
}

export function atomic(file: string, body: string, options: { onReplaced?: () => void; publicFile?: boolean } = {}) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  try {
    const existing = options.publicFile ? fs.lstatSync(file, { throwIfNoEntry: false }) : undefined;
    if (existing && !existing.isFile()) throw new Error('Expected a regular deployment file: ' + file);
    fs.writeFileSync(tmp, body, { mode: options.publicFile && !existing ? 0o666 : 0o600, flag: 'wx', flush: true });
    if (existing && process.platform !== 'win32') fs.chmodSync(tmp, existing.mode & 0o777);
    fs.renameSync(tmp, file);
    // The replacement is visible even if directory sync or cleanup fails.
    options.onReplaced?.();
    if (process.platform !== 'win32') {
      const dir = fs.openSync(path.dirname(file), 'r');
      try {
        fs.fsyncSync(dir);
      } finally {
        fs.closeSync(dir);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function load<T>(file: string, fallback: T): T {
  if (!fs.existsSync(file)) return fallback;
  if (!fs.lstatSync(file).isFile()) throw new Error('Expected a regular deployment file: ' + file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// Settled replays stay in the audit trail but never become active again.
export function latest(entry: RecordEntry, before?: Version) {
  for (let i = (before ? entry.versions.indexOf(before) : entry.versions.length) - 1; i >= 0; i--) {
    if (entry.versions[i].inclusion !== 'conflicted') return entry.versions[i];
  }
}

// Replaying the current transaction must not reclaim an old artifact path.
export function pendingBinding(entry: RecordEntry) {
  const plan = entry.pending?.plan;
  return plan && plan.txHash !== latest(entry)?.receipt.tx_hash ? plan.artifact.file : undefined;
}

export function scriptFor(receipt: Receipt) {
  return getScriptInfoFrom(deploymentRecipeFromJson({ cell_recipes: [receipt], dep_group_recipes: [] })).scriptsInfo;
}

function folder(root: string, ...segments: string[]) {
  for (const segment of segments) {
    root = path.join(root, safeName(segment));
    if (!fs.existsSync(root)) fs.mkdirSync(root, { mode: 0o700 });
    if (!fs.lstatSync(root).isDirectory()) throw new Error('Refusing a linked deployment directory.');
  }
  return root;
}

function sameDirectory(a: string, b: string) {
  const left = fs.lstatSync(a, { bigint: true, throwIfNoEntry: false });
  const right = fs.lstatSync(b, { bigint: true, throwIfNoEntry: false });
  if (!left?.isDirectory() || !right?.isDirectory()) return false;
  if (left.ino && right.ino) return left.dev === right.dev && left.ino === right.ino;
  return fs.realpathSync.native(a) === fs.realpathSync.native(b);
}

function regularFile(file: string) {
  const info = fs.lstatSync(file, { throwIfNoEntry: false });
  if (info && !info.isFile()) throw new Error('Expected a regular deployment file: ' + file);
  return !!info;
}

// v0.5.1 stored the supplied path verbatim. Compare its project-relative
// identity while keeping the rest of the TOML (including the lock) exact.
function sameBinding(actual: string, expected: string) {
  const normalized = (source: string) => {
    const data = toml.parse(source) as unknown as DeploymentToml;
    const location = data.cells?.[0]?.location;
    if (typeof location?.file === 'string' && location.file) location.file = deploymentArtifactPath(location.file);
    return data;
  };
  return isDeepStrictEqual(normalized(actual), normalized(expected));
}

function matchingMigration(file: string, receipt: ReceiptIdentity) {
  if (!regularFile(file)) return false;
  if (!sameReceipt(readReceipt(file), receipt)) throw new Error('Conflicting migration file: ' + file);
  return true;
}

function checkedTimestamp(name: string) {
  const timestamp = migrationTimestamp(safeName(name));
  if (timestamp === undefined) throw new Error('Invalid migration timestamp: ' + name);
  return timestamp;
}

// Reserve a monotonically increasing legacy filename even when the clock moves
// backwards or two deployments complete in the same second.
export function nextMigration(dir: string, floor?: string) {
  const disk = getNewestMigrationFile(dir);
  const newest = floor && (!disk || compareMigrationFiles(floor, disk) > 0) ? floor : disk;
  const now = getFormattedMigrationDate() + '.json';
  if (!newest) return now;
  const time = checkedTimestamp(path.basename(newest));
  if (compareMigrationFiles(now, newest) > 0) return now;
  const next = new Date(time + 1000).toISOString().slice(0, 19).replace('T', '-').replace(/:/g, '') + '.json';
  checkedTimestamp(next);
  return next;
}

export class OwnershipConflict extends Error {}

// Use the same identity for new batches, stored bindings and pending releases.
// A reviewed plan may refer to an artifact absent from the submission host.
export function artifactKeys(file: string) {
  const keys = ['path:' + deploymentArtifactPath(file)];
  const absolute = tryRealpathNative(file);
  if (absolute) {
    keys.push('real:' + absolute);
    const stat = fs.statSync(absolute, { bigint: true });
    if (stat.ino) keys.push('inode:' + stat.dev + ':' + stat.ino);
  }
  return keys;
}

export class Workspace {
  journal: Journal;
  scripts: NetworkMyScripts;
  private needsQuarantine = false;
  private readonly caseInsensitive: boolean;
  private conflictingStatus?: { generation: number; backup: string; reason: 'journal_behind' | 'journal_diverged' };
  get splitExport() {
    return !!Object.keys(this.journal.unverified ?? {}).length;
  }
  repairing(network: Network) {
    return !!this.journal.unverified?.[network];
  }
  requireReconciled(network: Network) {
    if (this.repairing(network))
      throw new Error(
        'split_export: run contract status --network ' + network + ' before modifying deployment records.',
      );
  }
  constructor(readonly root: string) {
    // The lock already exists for every writer. Probe that file rather than
    // creating prospective contract directories during batch validation.
    const probe = ['.offckb-deploy.lock', 'deployments.json', 'scripts.json'].find((f) => fs.existsSync(this.file(f)));
    this.caseInsensitive = probe ? fs.existsSync(this.file(probe.toUpperCase())) : process.platform === 'win32';
    this.journal = load(this.file('deployments.json'), { schema: 1, generation: 0, contracts: [] });
    if (
      this.journal.schema !== 1 ||
      !Number.isSafeInteger(this.journal.generation) ||
      !Array.isArray(this.journal.contracts)
    )
      throw new Error('Invalid deployment journal');
    const initialDigest = sha256(JSON.stringify(this.journal, null, 2));
    for (const c of this.journal.contracts) {
      safeName(c.id);
      safeName(c.exportKey);
      if (c.unavailable === 'ownership_conflict') c.ownershipWithdrawn = true;
      if (!Object.values(Network).includes(c.network) || !Array.isArray(c.versions))
        throw new Error('Invalid deployment entry');
    }
    const file = this.file('scripts.json');
    this.scripts = load(file, { devnet: {}, testnet: {}, mainnet: {} });
    for (const net of Object.values(Network))
      this.scripts[net] = Object.assign(Object.create(null), this.scripts[net] ?? {});
    const status = load<{ generation: number; scriptsSha256: string; journalSha256?: string } | null>(
      this.file('deployments-status.json'),
      null,
    );
    // An older backup is not an interrupted forward write. Preserve the
    // newer status (including pending tx hashes) until its journal is restored.
    const backup = status && 'exports-' + sha256(JSON.stringify(status)) + '.json';
    if (status && backup) {
      const diverged =
        status.generation === this.journal.generation &&
        status.journalSha256 !== undefined &&
        status.journalSha256 !== initialDigest;
      if (status.generation > this.journal.generation || diverged)
        this.conflictingStatus = {
          generation: status.generation,
          backup,
          reason: diverged ? 'journal_diverged' : 'journal_behind',
        };
    }
    const recoveryDir = this.file('.offckb-recovery');
    const source =
      backup && fs.existsSync(recoveryDir) && fs.lstatSync(recoveryDir).isDirectory()
        ? path.join(recoveryDir, backup)
        : undefined;
    const withheld = source ? load<Partial<NetworkMyScripts> | null>(source, null) : null;
    // The empty projection can already match the restored status. Carry
    // quarantine evidence forward across saves until revalidation finishes.
    if (backup && withheld && !this.conflictingStatus && !this.journal.restoreSources?.includes(backup))
      (this.journal.restoreSources ??= []).push(backup);
    const mismatch =
      !!(this.conflictingStatus || withheld) ||
      (!!(this.journal.generation || status) &&
        (!status ||
          status.generation !== this.journal.generation ||
          !fs.existsSync(file) ||
          sha256(fs.readFileSync(file)) !== status.scriptsSha256));
    for (const net of Object.values(Network)) {
      const records = this.entries(net);
      if (
        mismatch &&
        (this.conflictingStatus ||
          Object.keys(withheld?.[net] ?? {}).length ||
          this.repairing(net) ||
          records.length ||
          Object.keys(this.scripts[net]).length)
      ) {
        // Another checkout may add exports between failed repair attempts.
        // Merge those keys into quarantine so every incoming claim is checked.
        const legacy = Object.assign(
          Object.create(null),
          this.journal.unverified?.[net],
          withheld?.[net],
          this.scripts[net],
        );
        if (!this.conflictingStatus) for (const c of records) delete legacy[c.exportKey];
        (this.journal.unverified ??= {})[net] = legacy;
      }
      const quarantined = this.journal.unverified?.[net];
      if (quarantined) {
        this.journal.unverified![net] = Object.assign(Object.create(null), quarantined);
        this.scripts[net] = Object.create(null);
      }
    }
    this.needsQuarantine = mismatch && this.splitExport;
  }
  private get restoreHint() {
    if (!this.conflictingStatus) return undefined;
    const { reason, generation } = this.conflictingStatus;
    return `${reason}: restore the matching deployments.json generation ${generation} and its recovery files before running contract status.`;
  }
  recoveryHint(network: Network) {
    if (this.restoreHint) return this.restoreHint;
    if (this.repairing(network))
      return `split_export: run offckb contract status --network ${network} with the same --output to reconcile exports.`;
  }
  quarantine() {
    if (this.conflictingStatus) {
      const { backup } = this.conflictingStatus;
      const dir = folder(this.root, '.offckb-recovery');
      atomic(path.join(dir, backup), JSON.stringify(this.journal.unverified));
      atomic(this.file('scripts.json'), JSON.stringify(this.scripts, null, 2));
      throw new Error(this.restoreHint + ' The original status file was preserved.');
    }
    if (this.needsQuarantine) this.save();
  }
  legacyScripts(network: Network) {
    return this.journal.unverified?.[network] ?? this.scripts[network];
  }
  hasWithdrawnName(network: Network, ...names: string[]) {
    const keys = new Set(names.map((name) => this.nameKey(name)));
    return Object.keys(this.journal.withdrawn?.[network] ?? {}).some((name) => keys.has(this.nameKey(name)));
  }
  withdrawnScripts(network: Network) {
    const withdrawn = (this.journal.withdrawn ??= {});
    return (withdrawn[network] = Object.assign(Object.create(null), withdrawn[network]) as NetworkMyScripts[Network]);
  }
  // Historical payloads are immutable and private. Only their content hashes
  // are rewritten on each journal save. Do not trust a filename from disk.
  storeRecovery(value: Submission | Plan['transaction']) {
    const dir = folder(this.root, '.offckb-recovery');
    if (!fs.existsSync(path.join(dir, '.gitignore'))) atomic(path.join(dir, '.gitignore'), '*\n');
    const data = JSON.stringify(value);
    const digest = sha256(data);
    const file = path.join(dir, digest + '.json');
    if (!fs.existsSync(file)) atomic(file, data);
    else if (!fs.lstatSync(file).isFile() || sha256(fs.readFileSync(file)) !== digest)
      throw new Error('Corrupt deployment recovery package.');
    return digest;
  }
  readRecovery<T>(value: T | string): T {
    if (typeof value !== 'string') return value; // Earlier journals stored the full object.
    if (!/^[a-f0-9]{64}$/.test(value)) throw new Error('Invalid deployment recovery reference.');
    const dir = this.file('.offckb-recovery');
    const file = path.join(dir, value + '.json');
    if (!fs.existsSync(dir) || !fs.lstatSync(dir).isDirectory() || !fs.existsSync(file) || !fs.lstatSync(file).isFile())
      throw new Error('Missing private deployment recovery package. Restore .offckb-recovery from backup.');
    const data = fs.readFileSync(file);
    if (sha256(data) !== value) throw new Error('Corrupt deployment recovery package.');
    return JSON.parse(data.toString('utf8')) as T;
  }
  assertArtifact(network: Network, id: string, file: string) {
    if (!file) return;
    const keys = new Set(artifactKeys(file));
    for (const c of this.entries(network)) {
      if (c.id === id) continue;
      for (const other of [c.artifactWithdrawn ? undefined : c.file, pendingBinding(c)]) {
        if (other && artifactKeys(other).some((k) => keys.has(k)))
          throw new OwnershipConflict('This artifact belongs to another deployment (' + c.id + '). Specify its --id.');
      }
    }
  }
  file(name: string) {
    return path.join(this.root, name);
  }
  entries(network: Network) {
    return this.journal.contracts.filter((c) => c.network === network);
  }
  nameKey(name: string) {
    return this.caseInsensitive ? name.normalize('NFC').toLowerCase() : name;
  }
  lookup(network: Network, id: string, key: string) {
    this.requireReconciled(network);
    return this.checkNames(network, id, key);
  }
  checkNames(network: Network, id: string, key: string) {
    safeName(id);
    safeName(key);
    const dir = (name: string) => path.join(this.root, network, name);
    if (
      id !== key &&
      (Object.prototype.hasOwnProperty.call(this.scripts[network], id) ||
        (getNewestMigrationFile(path.join(dir(id), 'migrations')) && !sameDirectory(dir(id), dir(key))))
    )
      throw new Error('Contract ID conflicts with an existing legacy export key.');
    const requested = new Set([this.nameKey(id), this.nameKey(key)]);
    const matches = this.entries(network).filter(
      (c) =>
        [c.id, c.exportKey].some((n) => requested.has(this.nameKey(n))) ||
        sameDirectory(dir(c.exportKey), dir(key)) ||
        sameDirectory(dir(c.exportKey), dir(id)),
    );
    if (matches.length > 1 || matches.some((c) => c.id !== id || c.exportKey !== key))
      throw new Error('Contract ID or export key already belongs to another deployment.');
    return matches[0] as RecordEntry | undefined;
  }
  // Status and scripts.json must agree even during a split-export repair.
  private exportable(entry: RecordEntry, current: Version | undefined) {
    if (
      entry.pending ||
      entry.unavailable ||
      entry.ownershipWithdrawn ||
      entry.artifactWithdrawn ||
      this.repairing(entry.network)
    )
      return undefined;
    return current;
  }

  summary(entry: RecordEntry) {
    const current = latest(entry);
    const conflict = entry.conflicts?.at(-1);
    return {
      network: entry.network,
      id: entry.id,
      exportKey: entry.exportKey,
      managed: entry.managed,
      artifact: entry.file,
      pendingArtifact: pendingBinding(entry),
      status: entry.pending
        ? 'pending'
        : entry.unavailable || entry.ownershipWithdrawn || entry.artifactWithdrawn || !current
          ? 'unavailable'
          : 'confirmed',
      usable: !!this.exportable(entry, current),
      reason: this.conflictingStatus
        ? this.conflictingStatus.reason
        : this.repairing(entry.network)
          ? 'split_export'
          : (entry.unavailable ??
            (entry.pending
              ? entry.pending.plan.previous
                ? 'upgrade_pending'
                : 'deployment_pending'
              : !current && conflict
                ? 'input_conflict'
                : undefined)),
      txHash: entry.pending?.plan.txHash ?? current?.receipt.tx_hash ?? conflict?.txHash,
      approvalDigest:
        entry.pending?.plan.approvalDigest ??
        current?.approvalDigest ??
        (!current ? conflict?.approvalDigest : undefined),
      lastConfirmed: current?.receipt,
      blockHash: current?.inclusion ? undefined : current?.blockHash,
      outstandingReplays: entry.versions
        .filter((v) => v.inclusion === 'superseded')
        .map((v) => ({ txHash: v.receipt.tx_hash, approvalDigest: v.approvalDigest })),
    };
  }
  // Mutating callers hold the output lock. Validate the actual filesystem
  // before recording a pending release, an import or a changed binding.
  preflightExport(network: Network, key: string, unbound = false) {
    const net = path.join(this.root, safeName(network));
    const dir = path.join(net, safeName(key));
    const migrations = path.join(dir, 'migrations');
    // Inspect existing ancestors without creating empty legacy directories.
    for (const target of [net, dir, migrations]) {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false });
      if (!stat) {
        fs.accessSync(path.dirname(target), fs.constants.W_OK | fs.constants.X_OK);
        break;
      }
      if (!stat.isDirectory()) throw new Error('Expected a real deployment directory: ' + target);
      if (target !== net) fs.accessSync(target, fs.constants.W_OK | fs.constants.X_OK);
    }
    const tomlFile = path.join(dir, 'deployment.toml');
    if (regularFile(tomlFile) && unbound)
      throw new Error('Conflicting deployment TOML without a prior binding: ' + tomlFile);
    return { dir, migrations };
  }
  snapshotBinding(c: RecordEntry, artifact = c.pending?.plan.artifact.file) {
    const { dir } = this.preflightExport(c.network, c.exportKey);
    const tomlFile = path.join(dir, 'deployment.toml');
    if (!regularFile(tomlFile)) return null;
    const digest = sha256(fs.readFileSync(tomlFile));
    const current = latest(c);
    if (c.pending?.priorTomlSha256 !== undefined) {
      if (digest !== c.pending.priorTomlSha256)
        throw new Error('Conflicting deployment TOML changed while pending: ' + tomlFile);
    } else {
      if (!current || (!current.file && !artifact))
        throw new Error('Conflicting deployment TOML without a prior binding: ' + tomlFile);
      // Verify an explicit artifact against an unbound legacy receipt without
      // adopting its path until the operation succeeds.
      this.versionTarget(c, current.file ? current : { ...current, file: artifact! });
    }
    return digest;
  }
  // Commit the intent first. After any crash status can rebuild both projections
  // from the journal. The plain JSON reader loses a pending outpoint before send.
  save(
    options: {
      onJournalReplaced?: () => void;
      onStatusReplaced?: () => void;
      verifiedNetwork?: Network;
      promotion?: RecordEntry;
      priorTomlSha256?: string | null;
      replaceBinding?: boolean;
    } = {},
  ) {
    if (this.conflictingStatus) this.quarantine();
    const { verifiedNetwork, promotion } = options;
    const target = promotion && this.versionTarget(promotion, latest(promotion)!, options.replaceBinding);
    // A crash while changing bindings may leave the old TOML at the new
    // generation. Only that exact file is safe to replace on restart.
    if (promotion && target?.expected && regularFile(target.tomlFile)) {
      const previous = sha256(fs.readFileSync(target.tomlFile));
      if (options.priorTomlSha256 !== undefined && previous !== options.priorTomlSha256)
        throw new Error('Conflicting deployment TOML changed before promotion: ' + target.tomlFile);
      if (previous !== sha256(target.expected)) promotion.previousTomlSha256 = previous;
    }
    const { contracts, unverified } = this.journal;
    for (const c of contracts) {
      for (const refs of [c.previousReplays, c.importedTransactions]) {
        if (!refs) continue;
        for (const [key, value] of Object.entries(refs))
          if (typeof value !== 'string') refs[key] = this.storeRecovery(value);
      }
    }
    this.journal.generation++;
    let journalSha256: string;
    const saveJournal = () => {
      const content = JSON.stringify(this.journal, null, 2);
      atomic(this.file('deployments.json'), content, { onReplaced: options.onJournalReplaced });
      journalSha256 = sha256(content);
    };
    saveJournal();
    // A crash after writing a migration must leave its exact filename in
    // the journal so status can repair it or recovery can archive it.
    if (promotion) this.writeVersion(promotion, latest(promotion)!, target);
    // Keep the last copy of legacy keys in the journal until the verified
    // scripts file has been durably replaced. A restart can then retry either write.
    const repaired = verifiedNetwork && unverified?.[verifiedNetwork];
    if (verifiedNetwork && repaired) {
      this.scripts[verifiedNetwork] = Object.assign(Object.create(null), repaired);
      delete unverified![verifiedNetwork];
    }
    for (const c of contracts) {
      const current = this.exportable(c, latest(c));
      if (!current) delete this.scripts[c.network][c.exportKey];
      else this.scripts[c.network][c.exportKey] = scriptFor(current.receipt);
    }
    const body = JSON.stringify(this.scripts, null, 2);
    atomic(this.file('scripts.json'), body);
    let restored = false;
    for (const network of Object.values(Network)) {
      const hidden = this.journal.withdrawn?.[network];
      if (!hidden) continue;
      for (const name of Object.keys(hidden)) {
        if (!this.scripts[network][name]) continue;
        delete hidden[name];
        restored = true;
      }
    }
    const retire = this.splitExport ? [] : (this.journal.restoreSources ?? []);
    if (retire.length) delete this.journal.restoreSources;
    const changedBinding = promotion?.previousTomlSha256;
    if (promotion) delete promotion.previousTomlSha256;
    if (repaired || restored || retire.length || changedBinding) saveJournal();
    atomic(
      this.file('deployments-status.json'),
      JSON.stringify(
        {
          schema: 1,
          generation: this.journal.generation,
          scriptsSha256: sha256(body),
          journalSha256: journalSha256!,
          unverifiedNetworks: Object.keys(this.journal.unverified ?? {}),
          contracts: contracts.map((c) => this.summary(c)),
        },
        null,
        2,
      ),
      { onReplaced: options.onStatusReplaced },
    );
    for (const name of retire) {
      if (/^exports-[a-f0-9]{64}\.json$/.test(name))
        fs.rmSync(path.join(folder(this.root, '.offckb-recovery'), name), { force: true });
    }
    this.needsQuarantine = false;
  }
  rebind(c: RecordEntry, file: string) {
    this.assertArtifact(c.network, c.id, file);
    const current = latest(c);
    if (!current) throw new Error('Cannot rebind a deployment without a confirmed version.');
    current.file = c.file = file;
    delete c.artifactWithdrawn;
    this.save({ promotion: c, replaceBinding: true });
  }
  // A crash between journaling a rollback and moving its compatibility files
  // leaves archivePending set. Repeating this move is safe under the output lock.
  archiveRollback(c: RecordEntry) {
    if (!c.archivePending) return;
    const old = c.conflicts?.at(-1)?.rolledBack;
    const retired = c.versions.filter((v) => v.inclusion === 'conflicted' && !v.archived);
    if (old) retired.push(old);
    if (!retired.length) throw new Error('Missing rollback receipt.');
    const { dir, migrations } = this.preflightExport(c.network, c.exportKey);
    const moves: [string, string][] = [];
    for (const version of retired) {
      const file = path.join(migrations, safeName(version.migration));
      const archive = folder(
        this.root,
        c.network,
        c.exportKey,
        'orphaned',
        version.archiveDirectory ?? version.receipt.tx_hash,
      );
      const destination = path.join(archive, version.migration);
      const exists = matchingMigration(file, version.receipt);
      const archived = matchingMigration(destination, version.receipt);
      if (exists && archived) throw new Error('Conflicting rollback migration: ' + destination);
      if (exists) moves.push([file, destination]);
      // Settling a historical replay never moves a newer release's TOML.
      if (version === old) {
        const toml = path.join(dir, 'deployment.toml');
        const saved = path.join(archive, 'deployment.toml');
        const hasToml = regularFile(toml);
        if (regularFile(saved) && hasToml) throw new Error('Conflicting rollback TOML: ' + saved);
        if (hasToml) moves.push([toml, saved]);
      }
    }
    // Validate every source and destination before moving the first file.
    for (const [from, to] of moves) fs.renameSync(from, to);
    for (const version of retired) version.archived = true;
    delete c.archivePending;
  }
  // Submission and promotion must agree about the exact successor. A
  // removed predecessor still sets the lower bound for the next filename.
  migrationFor(c: RecordEntry, receipt: ReceiptIdentity, operation: 'release' | 'import' = 'release') {
    const { migrations } = this.preflightExport(c.network, c.exportKey);
    const previous = latest(c)?.migration;
    if (previous !== undefined) checkedTimestamp(previous);
    const recorded = new Map(
      c.versions.filter((v) => v.inclusion !== 'conflicted').map((v) => [v.migration, v.receipt]),
    );
    const names = migrationFiles(migrations);
    let successor: string | undefined;
    for (const name of names) {
      checkedTimestamp(name);
      const file = path.join(migrations, name);
      if (!regularFile(file)) throw new Error('Missing migration file: ' + file);
      const actual = readReceipt(file);
      const known = recorded.get(name);
      // A legacy import can have older, unjournaled versions. Validate
      // their lineage and check every recorded version against its receipt.
      if (
        actual.name !== c.exportKey ||
        (actual.type_id ?? null) !== (receipt.type_id ?? null) ||
        (known && !sameReceipt(actual, known))
      )
        throw new Error('Conflicting migration file: ' + file);
      if (previous && compareMigrationFiles(name, previous) <= 0) continue;
      // An explicit import can span several external upgrades. Only the
      // newest file must identify the verified live Cell. A local release
      // authorizes exactly one successor, including during retry.
      if (operation === 'import' && name !== names.at(-1)) continue;
      if (!sameReceipt(actual, receipt)) throw new Error('Conflicting migration file: ' + file);
      successor = name;
    }
    return successor ?? nextMigration(migrations, previous);
  }
  versionTarget(c: RecordEntry, v: Version, replaceBinding = false) {
    this.checkNames(c.network, c.id, c.exportKey);
    const { dir, migrations } = this.preflightExport(c.network, c.exportKey);
    const file = path.join(migrations, safeName(v.migration));
    const existing = matchingMigration(file, v.receipt);
    // A missing receipt can be recreated only if it will be the effective
    // migration selected by the legacy reader after the write.
    const newest = getNewestMigrationFile(migrations);
    if (newest && newest !== file && compareMigrationFiles(newest, file) >= 0)
      throw new Error('Conflicting newer migration file: ' + newest);
    const tomlFile = path.join(dir, 'deployment.toml');
    const expected = v.file
      ? deploymentToml({
          name: c.exportKey,
          enableTypeId: !!v.receipt.type_id,
          binFilePath: v.file,
          lockScript: ccc.Script.from(rpc.scriptTo(v.lock)),
        })
      : undefined;
    // An import without an artifact does not own a local TOML binding.
    // Check bound files during ordinary status and before replay.
    if (expected && !replaceBinding && regularFile(tomlFile)) {
      const actual = fs.readFileSync(tomlFile, 'utf8');
      if (actual === expected || sha256(actual) !== c.previousTomlSha256) {
        if (actual !== expected && !sameBinding(actual, expected))
          throw new Error('Conflicting deployment TOML: ' + tomlFile);
        return { file, existing, tomlFile, expected: undefined };
      }
    }
    return { file, existing, tomlFile, expected };
  }
  ensureVersion(c: RecordEntry, v: Version) {
    const target = this.versionTarget(c, v);
    if (!target.existing || target.expected) this.writeVersion(c, v, target);
    delete c.previousTomlSha256;
  }
  writeVersion(c: RecordEntry, v: Version, target = this.versionTarget(c, v)) {
    const { file, existing, tomlFile, expected } = target;
    if (!existing) {
      folder(this.root, c.network, c.exportKey, 'migrations');
      atomic(file, JSON.stringify({ cell_recipes: [v.receipt], dep_group_recipes: [] }, null, 2));
    }
    if (expected) atomic(tomlFile, expected);
  }
}

interface LockOwner {
  pid: number;
  host: string;
  token: string;
}

function owner(file: string) {
  try {
    return load<LockOwner | null>(file, null);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
}

function releaseLock(file: string, token: string) {
  if (owner(file)?.token === token) fs.unlinkSync(file);
}

// Reclaim markers carry the same ownership record as the primary lock. An
// interrupted reclamation is recovered under its own exclusive marker. Never
// unlink a stale path without comparing its token again under that marker.
function claim(file: string, temp: string, token: string, depth = 0): void {
  const busy = new Error('Another deployment is using this output directory. Retry when it finishes.');
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.linkSync(temp, file);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const old = owner(file);
    if (!old) continue;
    if (
      depth >= 12 ||
      old.host !== os.hostname() ||
      typeof old.token !== 'string' ||
      !old.token ||
      !Number.isInteger(old.pid) ||
      old.pid < 1 ||
      isProcessAlive(old.pid)
    )
      throw busy;
    const marker = file + '.reclaim';
    claim(marker, temp, token, depth + 1);
    try {
      const current = owner(file);
      if (current && current.token !== old.token) throw busy;
      if (current) fs.unlinkSync(file);
      try {
        fs.linkSync(temp, file);
        return;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw busy;
        throw e;
      }
    } finally {
      releaseLock(marker, token);
    }
  }
  throw busy;
}

// A single cross-network output lock also serializes per-contract reservations
// and legacy writers. Publish a complete PID record with an exclusive hard link.
export async function withOutputLock<T>(
  output: string,
  use: (workspace: Workspace) => Promise<T>,
  cleanupFailure?: (errors: string[]) => Error,
) {
  fs.mkdirSync(output, { recursive: true });
  const root = fs.realpathSync(output);
  const lock = path.join(root, '.offckb-deploy.lock');
  const temp = lock + '.' + randomUUID();
  const token = randomUUID();
  fs.writeFileSync(temp, JSON.stringify({ pid: process.pid, host: os.hostname(), token }), { flag: 'wx', mode: 0o600 });
  let claimed = false;
  let result: T;
  const errors: string[] = [];
  let primary: unknown;
  try {
    claim(lock, temp, token);
    claimed = true;
    const ws = new Workspace(root);
    // Persist withdrawals under the same lock before even opening the RPC.
    ws.quarantine();
    result = await use(ws);
  } catch (error) {
    primary = error;
    throw error;
  } finally {
    // Always attempt both removals. Neither may replace a deployment failure.
    try {
      if (claimed) releaseLock(lock, token);
    } catch (error) {
      errors.push('Output lock: ' + (error as Error).message);
    }
    try {
      fs.rmSync(temp, { force: true });
    } catch (error) {
      errors.push('Temporary lock: ' + (error as Error).message);
    }
    if (errors.length && primary) {
      if (primary instanceof BatchFailure)
        primary.details.cleanupErrors = [...(primary.details.cleanupErrors ?? []), ...errors];
      logger.warn('Output lock cleanup failed. ' + errors.join(' '));
    }
  }
  if (errors.length) throw cleanupFailure?.(errors) ?? new Error('Output lock cleanup failed. ' + errors.join(' '));
  return result;
}
