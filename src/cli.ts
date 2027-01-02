#!/usr/bin/env node
import { Command, CommanderError, InvalidArgumentError, Option, Argument } from 'commander';
import { startNode, stopNode } from './cmd/node';
import { accounts, AccountsOptions } from './cmd/accounts';
import { clean } from './cmd/clean';
import { setUTF8EncodingForWindows } from './util/encoding';
import { DepositOptions, deposit } from './cmd/deposit';
import { BatchFailure } from './deploy/results';
import { DeployOptions, deploy } from './cmd/deploy';
import { contractPrepare, contractQuick, contractPackage, contractRecords } from './cmd/contract';
import { TransferOptions, transfer } from './cmd/transfer';
import { BalanceOption, balanceOf } from './cmd/balance';
import { udtIssue, udtDestroy, UdtIssueOption, UdtDestroyOption } from './cmd/udt';
import { createScriptProject, CreateScriptProjectOptions } from './cmd/create';
import { Config, ConfigItem } from './cmd/config';
import { devnetConfig } from './cmd/devnet-config';
import { devnetFork } from './cmd/devnet-fork';
import { devnetInfo } from './cmd/devnet-info';
import { debugSingleScript, debugTransaction, parseSingleScriptOption } from './cmd/debug';
import { logsCommand, LogsOptions } from './cmd/logs';
import { exportSystemScripts, printSystemScripts } from './cmd/system-scripts';
import { transferAll } from './cmd/transfer-all';
import {
  fiberCleanCommand,
  fiberInit,
  fiberLogs,
  fiberStart,
  fiberStatusCommand,
  fiberStopCommand,
  FiberLogsOptions,
  FiberStartOptions,
} from './cmd/fiber';
import { FiberCleanOptions } from './fiber/clean';
import { CKBDebugger } from './tools/ckb-debugger';
import { resolveMainnetForkOverride } from './util/fork-safety';
import { logger } from './util/logger';
import { installBrokenPipeHandlers } from './util/shutdown';
import { Network } from './type/base';
import { status } from './cmd/status';
import { coreCommandIndex, registerPluginManagement } from './plugins/cli';

const version = require('../package.json').version;
const description = require('../package.json').description;

// fix windows terminal encoding of simplified chinese text
setUTF8EncodingForWindows();

const program = new Command();
program.name('offckb').description(description).version(version).enablePositionalOptions();
let activeCommand = 'offckb';

function commandPath(command: Command): string {
  const names: string[] = [];
  let current: Command | null = command;
  while (current?.parent) {
    names.unshift(current.name());
    current = current.parent;
  }
  return names.join('.') || 'offckb';
}

function collectRepeatableOption(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

// Registers the Mainnet-fork override flag plus the 0.4.9 name as a hidden
// deprecated alias; resolveMainnetForkOverride folds the alias into the new
// option before the command handler runs.
function mainnetForkOverrideOption(command: Command): Command {
  return command
    .option(
      '--allow-external-key-on-mainnet-fork',
      'Allow a non-built-in key on a Mainnet fork (copied inputs remain blocked)',
    )
    .addOption(
      new Option('--allow-mainnet-replay-risk', 'Deprecated alias of --allow-external-key-on-mainnet-fork').hideHelp(),
    );
}

program.option('--json', 'Output logs in JSON format for agent/programmatic consumption');
program.hook('preAction', (_thisCommand, actionCommand) => {
  activeCommand = commandPath(actionCommand);
  const opts = actionCommand.optsWithGlobals();
  if (opts.json) {
    logger.setJsonMode(true);
  }
});

const nodeCommand = program
  .command('node [CKB-Version]')
  .description('Use the CKB to start devnet')
  .option('--network <network>', 'Specify the network to deploy to', 'devnet')
  .option(
    '-b, --binary-path <binaryPath>',
    'Specify the CKB binary path to use, only for devnet, when set, will ignore version and network',
  )
  .option('--daemon', 'Run the node in the background as a daemon (devnet only)')
  .option(
    '--verbose',
    'Print the full raw node/miner output (default shows lifecycle events, script output, tx hashes, and RPC errors)',
  )
  .option('--fiber', 'Also start Fiber (FNN) nodes on the devnet (plain local chain only)')
  .option('--fnn-version <fnnVersion>', 'Specify the FNN version to use with --fiber')
  .option('--fnn-binary-path <fnnBinaryPath>', 'Specify a locally built FNN binary to use with --fiber')
  .option(
    '--fiber-nodes <count>',
    'Initial FNN node count (1-16, default 2); add nodes with fiber init',
    (value: string) => {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 16) {
        throw new InvalidArgumentError('--fiber-nodes must be an integer between 1 and 16');
      }
      return parsed;
    },
  )
  .action(
    async (
      version: string,
      options: {
        network: Network;
        binaryPath?: string;
        daemon?: boolean;
        verbose?: boolean;
        fiber?: boolean;
        fnnVersion?: string;
        fiberNodes?: number;
        fnnBinaryPath?: string;
      },
    ) => {
      return startNode({
        version,
        network: options.network,
        binaryPath: options.binaryPath,
        daemon: options.daemon,
        verbose: options.verbose,
        fiber: options.fiber,
        fnnVersion: options.fnnVersion,
        fiberNodes: options.fiberNodes,
        fnnBinaryPath: options.fnnBinaryPath,
      });
    },
  );

nodeCommand
  .command('stop')
  .description('Stop the running CKB devnet daemon')
  .option('--force', 'Stop CKB even while a foreground fiber environment is running (its FNNs keep running)')
  .action(async (options: { force?: boolean }) => stopNode(options));

const fiberCommand = program.command('fiber').description('Manage Fiber (FNN) nodes on the local devnet');

fiberCommand
  .command('init [FNN-Version]')
  .description('Prepare Fiber configs and keys without starting FNN (optional before start)')
  .addOption(
    new Option('--nodes <count>', 'Prepare node ids 1 through N (1-16, first-use default 2)')
      .argParser((value: string) => {
        const count = Number(value);
        if (!Number.isInteger(count) || count < 1 || count > 16)
          throw new InvalidArgumentError('--nodes must be between 1 and 16');
        return count;
      })
      .conflicts('add'),
  )
  .option('--add', 'Append one new node to an existing environment')
  .option('-b, --binary-path <binaryPath>', 'FNN binary to select when first preparing the environment')
  .addOption(
    new Option('--account-index <index>', 'Built-in funding account for --add')
      .argParser((value: string) => {
        const index = Number(value);
        if (!Number.isInteger(index) || index < 0)
          throw new InvalidArgumentError('--account-index must be a non-negative integer');
        return index;
      })
      .conflicts('randomAccount'),
  )
  .option('--random-account', 'Generate an unfunded account for --add')
  .action(fiberInit);

fiberCommand
  .command('start [FNN-Version]')
  .description('Start Fiber (FNN) nodes on the running devnet CKB')
  .option(
    '--nodes <count>',
    'Initial node count (1-16, default 2); existing environments retain their node list',
    (value: string) => {
      const parsed = Number(value);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 16) {
        throw new InvalidArgumentError('--nodes must be an integer between 1 and 16');
      }
      return parsed;
    },
  )
  .option('-b, --binary-path <binaryPath>', 'Specify a locally built FNN binary path to use')
  .option('--daemon', 'Run the fiber nodes in the background as a daemon')
  .action(async (version: string | undefined, options: FiberStartOptions) => {
    return fiberStart(version, options);
  });

fiberCommand
  .command('stop')
  .description('Stop the daemon-managed fiber nodes')
  .action(async () => fiberStopCommand());

fiberCommand
  .command('status')
  .description('Show the status of the local CKB and all fiber nodes')
  .action(async () => fiberStatusCommand());

fiberCommand
  .command('logs')
  .description('Show the log of a fiber node')
  .requiredOption('--node <id>', 'Which fiber node to read logs from', (value: string) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new InvalidArgumentError('--node must be a positive integer');
    }
    return parsed;
  })
  .option('-f, --follow', 'Stream new log lines as they are written (like tail -f)')
  .option('--tail <lines>', 'Show the last N lines before following', (value: string) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 0) {
      throw new InvalidArgumentError('--tail must be a non-negative integer');
    }
    return parsed;
  })
  .action((options: FiberLogsOptions) => fiberLogs(options));

fiberCommand
  .command('clean')
  .description('Clean the fiber environment (does not touch the devnet CKB config or chain data)')
  .option('-d, --data', 'Only remove the FNN stores, keep node accounts, identity keys and configs')
  .option('-y, --yes', 'Skip the confirmation prompt')
  .action(async (options: FiberCleanOptions) => fiberCleanCommand(options));

program
  .command('logs')
  .description('Show devnet logs: node (default), contract script debug output, miner, or RPC proxy events')
  .addArgument(
    new Argument('[target]', 'Which logs to show').choices(['node', 'script', 'miner', 'rpc']).default('node'),
  )
  .option('-f, --follow', 'Stream new log lines as they are written (like tail -f)')
  .option('--grep <pattern>', 'Only show lines containing the given text')
  .option('--tail <lines>', 'Show the last N lines before following', (value: string) => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed <= 0) {
      throw new InvalidArgumentError('--tail must be a positive integer');
    }
    return parsed;
  })
  .action((target: string, options: LogsOptions) => logsCommand(target, options));

program
  .command('create [project-name]')
  .description('Create a new CKB Smart Contract project in JavaScript.')
  .option('-m, --manager <manager>', 'Specify the package manager to use (npm, yarn, pnpm)')
  .option('-l, --language <language>', 'Specify the language to use (typescript, javascript)')
  .option('-c, --contract-name <name>', 'Specify the name for the first contract (default: hello-world)')
  .option('--no-interactive', 'Disable interactive prompts')
  .option('--no-install', 'Skip dependency installation')
  .option('--no-git', 'Skip git repository initialization')
  .action(async (projectName: string, options: CreateScriptProjectOptions) => {
    return await createScriptProject(projectName, options);
  });

const deployCommand = mainnetForkOverrideOption(
  program
    .command('deploy')
    .description('Deploy a file or directory on Devnet or Testnet')
    .option('--network <network>', 'Specify the network to deploy to', 'devnet')
    .option('--target <target>', 'Specify the script binaries file/folder path to deploy', './')
    .option(
      '-o, --output <output>',
      'Deployment records directory (defaults to OFFCKB_DEPLOYMENT_DIR if set)',
      './deployment',
    )
    .option('-t, --type-id', 'Create or upgrade Type IDs by artifact name')
    .option('--bytecode-only', 'Restrict selection to .bc files even with --only')
    .option('--fail-on-empty', 'Fail if no deployable artifacts match')
    .option('--privkey <privkey>', 'Specify the private key to deploy scripts (visible in shell history)')
    .option('--privkey-file <path>', 'Read the private key from a local file')
    .option(
      '--only <patterns>',
      'Only deploy artifacts matching file name or glob patterns (repeatable or comma-separated; overrides default ELF/.bc filter)',
      collectRepeatableOption,
    )
    .option(
      '--exclude <patterns>',
      'Exclude artifacts matching file name or glob patterns (repeatable or comma-separated)',
      collectRepeatableOption,
    )
    .option('-y, --yes', 'Skip confirmation prompt and deploy immediately'),
).action((options: DeployOptions) => deploy({ ...resolveMainnetForkOverride(options), reserved: plugins.reserved() }));

const contractCommand = program
  .command('contract')
  .description('Deploy, review and recover contracts with managed ckb-cli');
function validateDeploymentDirectory(cmd: Command) {
  const output = cmd.opts().output;
  if (typeof output === 'string' && (!output.trim() || output.startsWith('-')))
    throw new Error('Expected a deployment directory.');
}
deployCommand.hook('preAction', validateDeploymentDirectory);
function networkOptions(cmd: Command, quick = false) {
  return cmd
    .addOption(
      new Option('--network <network>', 'Target network')
        .choices(quick ? ['devnet', 'testnet'] : ['devnet', 'testnet', 'mainnet'])
        .default('devnet'),
    )
    .allowExcessArguments(false);
}
function recordsOptions(cmd: Command, quick = false) {
  return networkOptions(cmd, quick)
    .hook('preAction', validateDeploymentDirectory)
    .option(
      '-o, --output <directory>',
      'Deployment records directory (defaults to OFFCKB_DEPLOYMENT_DIR if set)',
      './deployment',
    );
}
function artifactOptions(cmd: Command) {
  return cmd
    .argument('<artifact>', 'ELF or .bc file, or registered contract ID')
    .option('--id <contract-id>', 'Stable project identifier');
}
artifactOptions(
  recordsOptions(
    contractCommand
      .command('prepare')
      .description('Generate a checked unsigned transaction without signing or broadcasting')
      .addArgument(new Argument('<action>').choices(['deploy', 'upgrade'])),
  ),
)
  .option('--migration <file>', 'Select an existing Type ID receipt for upgrade')
  .option('-t, --type-id', 'Create a new Type ID')
  .option('--from <address>', 'Funding and control address (required for public first deployments)')
  .option('--plan <file>', 'Write a new JSON plan')
  .action((action, artifact, options) => contractPrepare(action, artifact, { ...options }, plugins.reserved()));
for (const action of ['deploy', 'upgrade']) {
  const cmd = artifactOptions(
    recordsOptions(
      contractCommand
        .command(action)
        .description(
          action === 'deploy'
            ? 'Deploy one artifact with an optional stable --id'
            : 'Upgrade a Type ID contract in one step',
        ),
      true,
    ),
  )
    .option('--privkey-file <file>', 'Use a dedicated signing key')
    .option('-y, --yes', 'Confirm Testnet submission');
  if (action === 'deploy') cmd.option('-t, --type-id', 'Create an upgradable Type ID');
  else cmd.option('--migration <file>', 'Select an existing Type ID receipt for upgrade');
  cmd.action((artifact, options) => contractQuick(action, artifact, { ...options }, plugins.reserved()));
}
for (const action of ['review', 'sign', 'submit']) {
  const sub = contractCommand.command(action).description(
    {
      review: 'Verify and display a plan and its approval digest',
      sign: 'Sign an approved plan without broadcasting',
      submit: 'Verify and submit an approved signed plan',
    }[action]!,
  );
  const cmd = (action === 'submit' ? recordsOptions(sub) : networkOptions(sub)).requiredOption(
    '--plan <file>',
    'Prepared plan',
  );
  if (action !== 'review')
    cmd
      .requiredOption('--approve <digest>', 'Exact reviewed approval digest')
      .requiredOption('--signed <file>', 'Detached signature file');
  if (action === 'sign') cmd.requiredOption('--privkey-file <file>', 'ckb-cli private key file on the signing host');
  cmd.action((options) => contractPackage(action, { ...options }, plugins.reserved()));
}
recordsOptions(contractCommand.command('import <id>').description('Register a confirmed live deployment'))
  .option('--migration <file>', 'Existing migration receipt')
  .option('--out-point <hash:index>', 'Live code Cell')
  .option('--artifact <path>', 'Bind a local build path')
  .action((id, options) => contractRecords('import', id, { ...options }));
for (const action of ['list', 'status', 'history', 'retry', 'recover']) {
  const cmd = recordsOptions(
    contractCommand.command(action).description(
      {
        list: 'List local deployment records without contacting the network',
        status: 'Check the network and refresh exports. Pass an ID or transaction hash for details',
        history: 'Show recorded releases',
        retry: 'Recheck or retry an approved pending or rolled-back transaction',
        recover: 'Release a blocked deployment with a confirmed conflicting spend',
      }[action]!,
    ),
  );
  if (action === 'list') cmd.action((options) => contractRecords(action, undefined, { ...options }));
  else {
    cmd.argument(action === 'status' ? '[id]' : '<id>');
    if (action === 'retry' || action === 'recover')
      cmd.requiredOption(
        '--approve <digest>',
        action === 'retry' ? 'Exact approval digest' : 'Approval digest or orphaned imported transaction hash',
      );
    if (action === 'recover')
      cmd
        .requiredOption('--conflicting-tx <hash>', 'Confirmed transaction spending an approved input')
        .option('--ancestor-approve <digest>', 'Also approve the managed parent of a pending or detached release');
    cmd.action((id, options) => contractRecords(action, id, { ...options }));
  }
}

program
  .command('debug')
  .option('--tx-hash <txHash>', 'Specify the transaction hash to debug with')
  .option('--single-script <singleScript>', 'Specify the cell script to debug with')
  .option('--bin <bin>', 'Specify a binary to replace the script to debug with')
  .option('--network <network>', 'Specify the network to debug', 'devnet')
  .description('Quickly debug transaction with tx-hash')
  .action(async (option) => {
    // For debugging, tx-hash is required
    if (!option.txHash) {
      throw new Error('--tx-hash is required for debugging operations');
    }

    const txHash = option.txHash;
    if (option.singleScript) {
      const { cellType, cellIndex, scriptType } = parseSingleScriptOption(option.singleScript);
      return await debugSingleScript(txHash, cellIndex, cellType, scriptType, option.network, option.bin);
    }
    return await debugTransaction(txHash, option.network);
  });

program
  .command('system-scripts')
  .addOption(
    new Option(
      '--export-style <exportStyle>',
      'Specify the export format; lumos and ccc print plain JSON (default: system)',
    ).choices(['system', 'lumos', 'ccc']),
  )
  .addOption(
    new Option('--network <network>', 'Specify the CKB blockchain network (default: devnet)').choices([
      'devnet',
      'testnet',
      'mainnet',
    ]),
  )
  .option(
    '-o, --output <output>',
    'Write JSON to this file; without --network or --export-style it contains the system scripts of all networks',
  )
  .description('Print/Output system scripts of the CKB blockchain')
  .action(async (option) => {
    // --network has no commander default: with --output, passing it explicitly
    // selects a single network instead of the all-networks file.
    const { network, exportStyle: style, output } = option;
    if (output) {
      await exportSystemScripts({ output, style, network });
      logger.success(`File ${output} generated successfully.`);
      return;
    }
    return printSystemScripts({ style, network });
  });

program
  .command('clean')
  .description('Reset the devnet (deletes data); stop the chain first')
  .option('-d, --data', 'Delete chain and Fiber stores, keep configs, accounts and keys')
  .action((options: { data?: boolean }) => clean(options));
const accountsCommand = program
  .command('accounts')
  .description('Print account list info')
  .addOption(
    new Option('--network <network>', 'Specify the network to encode addresses for and read balances from')
      .choices(['devnet', 'testnet'])
      .default('devnet'),
  )
  .option('--with-balance', 'Query the spendable CKB balance of each account')
  .addOption(new Option('--show-private-keys', 'Include built-in dev private keys (default, except on a Mainnet fork)'))
  .addOption(
    new Option('--hide-private-keys', 'Omit private keys, e.g. when output is captured in logs').conflicts(
      'showPrivateKeys',
    ),
  )
  .action(async (options: AccountsOptions) => {
    await accounts(options);
  });

program
  .command('deposit [toAddress] [amountInCKB]')
  .description('Deposit CKB (devnet/testnet) or testnet faucet cWBTC to address')
  .option('--network <network>', 'Specify the network to deposit to', 'devnet')
  .addOption(new Option('--asset <asset>', 'Faucet asset to claim on testnet').choices(['ckb', 'cwbtc']).default('ckb'))
  .option(
    '--faucet-url <url>',
    'Override the testnet faucet base URL (default: $OFFCKB_FAUCET_URL or https://faucet-new.nervos.org)',
  )
  .option(
    '--timeout <seconds>',
    'Overall timeout in seconds to wait for testnet faucet claim confirmation',
    (value: string) => {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new InvalidArgumentError('--timeout must be a positive number of seconds');
      }
      return seconds;
    },
    300,
  )
  .option('-r, --proxy-rpc', 'Use Proxy RPC to connect to blockchain')
  .action(async (toAddress: string, amountInCKB: string | undefined, options: DepositOptions) => {
    await deposit(toAddress, amountInCKB, options);
  });

mainnetForkOverrideOption(
  program
    .command('transfer [toAddress] [amount]')
    .description('Transfer CKB or UDT tokens to address, only devnet and testnet')
    .option('--network <network>', 'Specify the network to transfer to', 'devnet')
    .option('--privkey <privkey>', 'Specify the private key to transfer (visible in shell history)')
    .option('--privkey-file <path>', 'Read the private key from a local file')
    .addOption(new Option('--udt-kind <kind>', 'Specify the UDT kind').choices(['sudt', 'xudt']))
    .option('--udt-type-args <typeArgs>', 'Specify the UDT type script args to transfer UDT')
    .option('-r, --proxy-rpc', 'Use Proxy RPC to connect to blockchain'),
).action(async (toAddress: string, amount: string, options: TransferOptions) => {
  await transfer(toAddress, amount, resolveMainnetForkOverride(options));
});

mainnetForkOverrideOption(
  program
    .command('transfer-all [toAddress]')
    .description('Transfer All CKB tokens to address, only devnet and testnet')
    .option('--network <network>', 'Specify the network to transfer to', 'devnet')
    .option('--privkey <privkey>', 'Specify the private key (visible in shell history)')
    .option('--privkey-file <path>', 'Read the private key from a local file')
    .option('-r, --proxy-rpc', 'Use Proxy RPC to connect to blockchain'),
).action(async (toAddress: string, options: TransferOptions) => {
  await transferAll(toAddress, resolveMainnetForkOverride(options));
});

program
  .command('balance <toAddress>')
  .description('Check account balance (CKB + detected SUDT/xUDT), only devnet and testnet')
  .option('--network <network>', 'Specify the network to check', 'devnet')
  .addOption(new Option('--udt-kind <kind>', 'Filter by UDT kind').choices(['sudt', 'xudt']))
  .option('--udt-type-args <typeArgs>', 'Filter by UDT type script args')
  .option('--no-udt', 'Skip UDT balance scan')
  .action(async (toAddress: string, options: BalanceOption) => {
    await balanceOf(toAddress, options);
  });

const udtCommand = program.command('udt').description('UDT token commands');

mainnetForkOverrideOption(
  udtCommand
    .command('issue <amount>')
    .description('Issue new UDT tokens, only devnet and testnet')
    .option('--network <network>', 'Specify the network', 'devnet')
    .addOption(new Option('--udt-kind <kind>', 'Specify the UDT kind').choices(['sudt', 'xudt']).default('sudt'))
    .option('--type-args <typeArgs>', 'Specify the UDT type script args (xudt only; defaults to signer lock hash)')
    .option('--to <toAddress>', 'Specify the receiver address (defaults to signer)')
    .option('--privkey <privkey>', 'Specify the private key to issue UDT (visible in shell history)')
    .option('--privkey-file <path>', 'Read the private key from a local file'),
).action(async (amount: string, options: UdtIssueOption) => {
  await udtIssue(amount, resolveMainnetForkOverride(options));
});

mainnetForkOverrideOption(
  udtCommand
    .command('destroy <amount>')
    .description('Destroy UDT tokens, only devnet and testnet')
    .option('--network <network>', 'Specify the network', 'devnet')
    .addOption(new Option('--udt-kind <kind>', 'Specify the UDT kind').choices(['sudt', 'xudt']).default('sudt'))
    .requiredOption('--type-args <typeArgs>', 'Specify the UDT type script args')
    .option('--privkey <privkey>', 'Specify the private key to destroy UDT (visible in shell history)')
    .option('--privkey-file <path>', 'Read the private key from a local file'),
).action(async (amount: string, options: UdtDestroyOption) => {
  await udtDestroy(amount, resolveMainnetForkOverride(options));
});

program
  .command('debugger')
  .description('Port of the raw CKB Standalone Debugger')
  .passThroughOptions()
  .allowUnknownOption()
  .helpOption(false) // Disable the default help option
  .action(async (...args: unknown[]) => {
    // Commander already split the plugin arguments from the command name and
    // consumed the `--` separator; passing raw process.argv would inject the
    // literal `debugger` token into the binary's arguments.
    const command = args[args.length - 1] as { args: string[] };
    return CKBDebugger.runWithArgs(command.args);
  });

program
  .command('status')
  .description('Show ckb-tui status interface')
  .addOption(
    new Option('--network <network>', 'Specify the network whose node status to monitor')
      .choices(['devnet', 'testnet', 'mainnet'])
      .default('devnet'),
  )
  .action(async (option) => {
    await status({ network: option.network });
  });

program
  .command('config <action> [item] [value]')
  .description('do a configuration action')
  .action((action, item, value) => Config(action, item as ConfigItem, value));

const devnetCommand = program.command('devnet').description('Devnet utility commands');

devnetCommand
  .command('config')
  .description('Open a full-screen editor to tweak devnet config files')
  .option(
    '-s, --set <key=value>',
    'Set a devnet config field non-interactively (repeatable), e.g. --set ckb.logger.filter=info',
    (value: string, previous: string[] = []) => [...previous, value],
    [],
  )
  .action(devnetConfig);

devnetCommand
  .command('info')
  .description('Show fork metadata and node/indexer readiness')
  .action(async () => {
    await devnetInfo();
  });

devnetCommand
  .command('fork')
  .description('Fork an existing mainnet/testnet chain data directory into the local devnet')
  .option('--from <dir>', 'Path to the source CKB node directory used with `ckb -C`')
  .option('--source <source>', 'Source chain: mainnet or testnet (auto-detected from the source ckb.toml when omitted)')
  .option('--spec-file <path>', 'Use a local chain spec file instead of downloading it')
  .option('--force', 'Replace the existing devnet (or a previous fork)')
  .option('--migrate', 'Migrate only the copied database when the selected CKB version requires it')
  .option('--dry-run', 'Run source/spec/database preflight without replacing the current devnet')
  .action(devnetFork);

const plugins = registerPluginManagement(program);

function normalizeGlobalJsonFlag(argv: string[]): string[] {
  const jsonRequested = argv.slice(2).includes('--json');
  if (!jsonRequested) return argv;
  return [argv[0], argv[1], '--json', ...argv.slice(2).filter((arg) => arg !== '--json')];
}

function configureCommanderErrors(command: Command) {
  command.exitOverride();
  command.configureOutput({
    writeErr: (text) => {
      if (!logger.isJsonMode()) process.stderr.write(text);
    },
  });
  command.commands.forEach(configureCommanderErrors);
}

// Re-exported so production-bundle smoke scripts can set Request.transport on the bundled module.
export { Request } from './util/request';

export async function runCli(argv: string[] = process.argv): Promise<void> {
  installBrokenPipeHandlers();
  try {
    const commandIndex = coreCommandIndex(program, argv);
    if (argv.slice(2, commandIndex === -1 ? argv.length : commandIndex).includes('--json')) logger.setJsonMode(true);
    // Determine the plugin boundary before the legacy global flag normalization.
    // Only core arguments may participate in --json promotion.
    const invocation = plugins.prepare(argv);
    const normalizedArgv = normalizeGlobalJsonFlag(invocation.argv);
    if (normalizedArgv.includes('--json')) logger.setJsonMode(true);
    if (!normalizedArgv.slice(2).length) {
      program.outputHelp();
      return;
    }
    configureCommanderErrors(program);
    // runCli is reusable: an earlier invocation must not select a later one's network or balance query.
    accountsCommand.setOptionValueWithSource('network', 'devnet', 'default');
    accountsCommand.setOptionValueWithSource('withBalance', undefined, 'default');
    for (const command of [deployCommand, ...contractCommand.commands])
      for (const option of command.options) {
        const value =
          option.attributeName() === 'output'
            ? process.env.OFFCKB_DEPLOYMENT_DIR || option.defaultValue
            : option.defaultValue;
        command.setOptionValueWithSource(option.attributeName(), value, 'default');
      }
    await program.parseAsync(normalizedArgv);
    if (
      !invocation.delegated() &&
      logger.isJsonMode() &&
      !logger.hasResult() &&
      (process.exitCode == null || process.exitCode === 0)
    ) {
      logger.result({ command: activeCommand, completed: true });
    }
  } catch (error) {
    if (error instanceof CommanderError && error.exitCode === 0) return;
    const message = error instanceof Error ? error.message : String(error);
    const code = error instanceof CommanderError ? error.code : 'COMMAND_FAILED';
    // Commander errors were already written to stderr once by writeErr in
    // configureCommanderErrors (non-JSON mode); re-emitting would duplicate
    // the line. In JSON mode writeErr is suppressed, so logger.failure emits
    // the single structured record instead.
    if (!(error instanceof CommanderError) || logger.isJsonMode()) {
      if (error instanceof BatchFailure) logger.failure(code, message, error.details);
      else logger.failure(code, message);
    }
    process.exitCode = error instanceof CommanderError ? error.exitCode : 1;
  }
}

if (require.main === module) {
  void runCli();
}
