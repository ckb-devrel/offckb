#!/usr/bin/env node

/**
 * Deploy script for CKB contracts
 *
 * This script deploys all built contracts using the offckb deploy command.
 *
 * Fixed parameters:
 * - target: dist/ (where all built contracts are located)
 * - output defaults to deployment/ and follows OFFCKB_DEPLOYMENT_DIR or --output
 *
 * Command line arguments accepted:
 * - --network: Network to deploy to (devnet, testnet) - defaults to devnet
 * - --privkey-file: Path to a dedicated test key
 * - --type-id: Whether to use upgradable type id - defaults to false
 * - --yes, -y: Skip confirmation prompt and deploy immediately - defaults to false
 *
 * Usage:
 *   pnpm run deploy
 *   pnpm run deploy --network testnet --privkey-file /path/to/test.key
 *   pnpm run deploy --network testnet --privkey-file /path/to/test.key --type-id
 *   pnpm run deploy --yes
 */

import { spawn } from 'child_process';
import { parseArgs } from 'node:util';
import fs from 'fs';
import { fileURLToPath } from 'url';
import path from 'path';

function parseDeployArgs() {
  let args = process.argv.slice(2);

  // Skip the first argument if it's "--" (npm/pnpm script separator)
  if (args.length > 0 && args[0] === '--') {
    args = args.slice(1);
  }

  const { values } = parseArgs({
    args,
    options: {
      only: { type: 'string', multiple: true },
      exclude: { type: 'string', multiple: true },
      'fail-on-empty': { type: 'boolean' },
      network: { type: 'string', default: 'devnet' },
      output: { type: 'string', short: 'o' },
      privkey: { type: 'string' },
      'privkey-file': { type: 'string' },
      'type-id': { type: 'boolean', short: 't' },
      yes: { type: 'boolean', short: 'y' },
    },
  });
  if (!['devnet', 'testnet'].includes(values.network)) throw new Error('Use offckb contract prepare for Mainnet.');
  if (values['privkey-file'] !== undefined && !values['privkey-file'].trim())
    throw new Error('Expected a non-empty --privkey-file path.');
  if (values.privkey && values['privkey-file']) throw new Error('Specify only one key source.');
  return values;
}

function main() {
  // Fixed parameters for the template project
  const TARGET = 'dist';

  // Parse command line arguments
  const options = parseDeployArgs();
  const NETWORK = options.network;
  const OUTPUT = options.output ?? (process.env.OFFCKB_DEPLOYMENT_DIR || 'deployment');
  if (!OUTPUT.trim() || OUTPUT.startsWith('-')) throw new Error('Expected a deployment directory.');
  // cmd.exe handles Windows npm shims. Keep shell syntax out of its arguments.
  if (process.platform === 'win32' && !/^[a-zA-Z0-9._/\\:-]+$/.test(OUTPUT))
    throw new Error('Use a simple output path on Windows, for example deployment-devnet-2.');
  const PRIVKEY = options.privkey;
  const TYPE_ID = options['type-id'];
  const YES = options.yes;

  // Validate that dist directory exists
  if (!fs.existsSync(TARGET)) {
    console.error('❌ Error: dist/ directory not found.');
    console.error('   Please run "npm run build" first to build your contracts.');
    process.exit(1);
  }

  // Check if there are any .bc files to deploy
  const distFiles = fs.readdirSync(TARGET);
  const bcFiles = distFiles.filter((file) => path.extname(file).toLowerCase() === '.bc');

  if (bcFiles.length === 0) {
    console.error('❌ Error: No .bc files found in dist/ directory.');
    console.error('   Please run "npm run build" first to build your contracts.');
    process.exit(1);
  }

  console.log(`🔎 Found ${bcFiles.length} contract(s): ${bcFiles.map((f) => path.parse(f).name).join(', ')}`);
  console.log(`   📁 Target: ${TARGET}`);
  console.log(`   📄 Output: ${OUTPUT}`);
  console.log(`   🌐 Network: ${NETWORK}`);
  if (TYPE_ID) {
    console.log(`   🔄 Type ID: enabled (upgradable)`);
  }
  if (PRIVKEY) {
    console.log(`   🔑 Custom private key: provided`);
  }
  console.log('');

  // Build offckb deploy command
  const args = ['deploy', '--bytecode-only', '--network', NETWORK, '--target', TARGET, '--output', OUTPUT];

  for (const flag of ['only', 'exclude']) {
    for (const pattern of options[flag] ?? []) {
      if (process.platform === 'win32' && !/^[a-zA-Z0-9._*,?\[\]-]+$/.test(pattern))
        throw new Error('Use a simple file pattern on Windows.');
      args.push('--' + flag + '=' + pattern);
    }
  }
  if (options['fail-on-empty']) args.push('--fail-on-empty');
  if (TYPE_ID) {
    args.push('--type-id');
  }

  const env = { ...process.env };
  if (PRIVKEY) env.OFFCKB_PRIVATE_KEY = PRIVKEY;
  if (options['privkey-file']) {
    // Windows npm shims require cmd.exe. Only validated arguments reach the shell.
    if (process.platform === 'win32') {
      const key = fs.readFileSync(options['privkey-file'], 'utf8').trim();
      if (!key) throw new Error('Empty private key file.');
      env.OFFCKB_PRIVATE_KEY = key;
    } else {
      args.push('--privkey-file', options['privkey-file']);
    }
  }

  if (YES) {
    args.push('--yes');
  }

  // Use offckb command - should be available in PATH
  const offckbCmd = 'offckb';

  console.log(`🚀 Deploying contracts...`);

  console.log(`🖥️  Platform: ${process.platform}`);
  console.log('');

  // Execute the deploy command
  const deployProcess = spawn(offckbCmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    env,
  });

  deployProcess.on('close', (code) => {
    // The CLI also exits successfully on cancellation or an empty selection.
    // Let it report the actual outcome for each contract.
    process.exit(code ?? 1);
  });

  deployProcess.on('error', (error) => {
    console.error('❌ Error running deploy command:', error.message);

    console.error('');
    console.error('💡 Troubleshooting:');
    console.error('   1. Make sure offckb is installed:');
    console.error('      npm install -g @offckb/cli');
    console.error('      # or');
    console.error('      pnpm add -g @offckb/cli');
    console.error('   2. Check if offckb is in your PATH');
    console.error('   3. Try running the command manually to see the exact error');
    process.exit(1);
  });
}

// Run main function if this script is executed directly
// Use URL comparison for cross-platform compatibility (Windows uses backslashes in process.argv)
const __filename = fileURLToPath(import.meta.url);
if (path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main();
}
