import { spawn } from 'node:child_process';
import {
  createSignalProcessConnection,
  type SignalConnection,
  type SignalProcess,
} from '../chat-sdk/signal.ts';
import { serviceEnvironment } from '../process.ts';

export const signalBridgeCommand = ['nod-signal-bridge'];

export function createSignalContainerConnection(
  container = 'nod-signal',
  launch: (command: string, args: string[]) => SignalProcess = (command, args) =>
    spawn(command, args, {
      env: serviceEnvironment(),
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
    }),
): SignalConnection {
  if (!/^nod-signal(?:-[a-zA-Z0-9_-]+)?$/.test(container))
    throw new Error('SIGNAL_CONTAINER must identify a Nod Signal container.');
  return createSignalProcessConnection(() =>
    launch('docker', ['exec', '-i', '--user', 'signal-cli', container, ...signalBridgeCommand]),
  );
}
