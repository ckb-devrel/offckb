import { ChildProcess, spawn } from 'child_process';
import {
  bindChildrenToProcessLifetime,
  LIFETIME_SIGNALS,
  LifetimeSignal,
  signalExitCode,
} from '../util/child-lifetime';
import { enterGracefulShutdown } from '../util/shutdown';
import { createPluginContext } from './context';
import { acquirePlugin } from './store';
import { assertSandboxSupported, preparePluginExecution } from './sandbox';
import { signalPluginChild as signalChild } from './process';

export async function runPlugin(command: string, args: string[], json: boolean, port = 7070): Promise<void> {
  const lease = acquirePlugin(command, (mode) => {
    if (mode === 'sandbox') assertSandboxSupported();
  });
  let context: ReturnType<typeof createPluginContext> | undefined;
  let execution: Awaited<ReturnType<typeof preparePluginExecution>> | undefined;
  try {
    // Help is delegated without reading settings, exporting scripts or requiring a chain.
    const helpOnly = args.length === 1 && (args[0] === '--help' || args[0] === '-h');
    if (!helpOnly) context = createPluginContext(lease.plugin, json);
    execution = await preparePluginExecution(lease.plugin, context?.file, lease.readPaths, args, port, lease.mode);
    process.exitCode = await runPluginChild(execution);
  } finally {
    try {
      execution?.dispose();
    } finally {
      try {
        context?.dispose();
      } finally {
        lease.release();
      }
    }
  }
}

/** File-based operations must not inherit stdin or mix tool output into the CLI's JSON result. */
export async function runPluginChild(
  execution: Awaited<ReturnType<typeof preparePluginExecution>>,
  operation?: { name: string; timeoutMs: number; sensitive?: boolean },
): Promise<number> {
  const guard = bindChildrenToProcessLifetime();
  const listeners: Array<[LifetimeSignal, () => void]> = [];
  let child: ChildProcess | undefined;
  let termination: NodeJS.Timeout | undefined;
  let deadline: NodeJS.Timeout | undefined;
  let timedOut = false;
  let diagnostic = '';
  let requestedSignal: LifetimeSignal | undefined;
  const onExit = () => {
    if (child) signalChild(child, 'SIGKILL');
  };
  try {
    child = spawn(execution.command, execution.args, {
      stdio: operation ? ['ignore', 'ignore', 'pipe'] : 'inherit',
      cwd: execution.cwd,
      env: execution.env,
      shell: false,
      detached: process.platform !== 'win32',
    });
    guard.track(child);
    if (operation) {
      child.stderr?.on('data', (chunk: Buffer) => {
        if (!operation.sensitive) diagnostic = (diagnostic + chunk.toString()).slice(-2048);
      });
      deadline = setTimeout(() => {
        timedOut = true;
        signalChild(child!, 'SIGKILL');
      }, operation.timeoutMs);
    }
    process.on('exit', onExit);
    for (const signal of LIFETIME_SIGNALS) {
      const listener = () => {
        enterGracefulShutdown();
        const repeated = requestedSignal !== undefined;
        requestedSignal ??= signal;
        signalChild(child!, repeated ? 'SIGKILL' : signal);
        if (!termination) {
          termination = setTimeout(() => signalChild(child!, 'SIGKILL'), 3000);
          termination.unref();
        }
      };
      listeners.push([signal, listener]);
      process.on(signal, listener);
    }
    const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      // kill() can emit another error during the final cleanup attempt.
      child!.on('error', reject);
      child!.once('close', (code, signal) => resolve({ code, signal }));
    });
    const code = requestedSignal
      ? signalExitCode(requestedSignal)
      : (result.code ??
        (result.signal && LIFETIME_SIGNALS.includes(result.signal as LifetimeSignal)
          ? signalExitCode(result.signal as LifetimeSignal)
          : 1));
    if (operation && timedOut) throw new Error(`${operation.name} timed out`);
    if (operation && code !== 0) {
      throw new Error(`${operation.name} failed (exit ${code})${diagnostic.trim() ? ': ' + diagnostic.trim() : ''}`);
    }
    return code;
  } finally {
    if (deadline) clearTimeout(deadline);
    if (termination) clearTimeout(termination);
    for (const [signal, listener] of listeners) process.removeListener(signal, listener);
    process.removeListener('exit', onExit);
    if (child) signalChild(child, 'SIGKILL');
    guard.stopAll();
    guard.dispose();
  }
}
