import { runProcess } from '../process.ts';

export interface WorkspaceNetworkControl {
  setLanAccess(enabled: boolean): Promise<void>;
}

export function createWorkspaceNetworkControl(
  container: string,
  run: typeof runProcess = runProcess,
): WorkspaceNetworkControl {
  if (!/^nod-workspace-network(?:-[a-zA-Z0-9_-]+)?$/.test(container))
    throw new Error('WORKSPACE_NETWORK_CONTAINER must identify a Nod workspace firewall.');
  return {
    async setLanAccess(enabled) {
      const result = await run(
        'docker',
        [
          'exec',
          '--interactive',
          '--user',
          'root',
          container,
          '/usr/local/bin/nod-workspace-network',
          '--set-lan-access',
          String(enabled),
        ],
        { timeoutMs: 15_000, maxBytes: 4096 },
      );
      if (result.exitCode)
        throw new Error(
          `Could not update workspace LAN access: ${result.stderr.trim() || `exit code ${result.exitCode}`}.`,
        );
    },
  };
}
