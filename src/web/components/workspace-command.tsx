import i18n from '../lib/i18n';
import { useRef } from 'react';
import { ChevronRight, LoaderCircle } from '../ui/icons';
import type { WorkspaceCommand } from '../../shared/contracts';
import type { TrustStep } from '../../shared/trust';
import { usePageData } from '../hooks/use-page-data';
import { Dialog, DialogContent, DialogDescription, DialogTitle, Loading, Notice } from '../ui/ui';
import './workspace-command.css';

type Command = NonNullable<TrustStep['command']>;

function commandStatus(command: Command) {
  if (command.state === 'running') return i18n.t('workspaceCommand.running');
  if (command.state === 'interrupted') return i18n.t('workspaceCommand.interrupted');
  if (command.state === 'failed') return i18n.t('workspaceCommand.failed');
  return command.exitCode === null
    ? i18n.t('workspaceCommand.finished')
    : i18n.t('workspaceCommand.exit', { code: command.exitCode });
}

export function WorkspaceCommandLine({ command, onOpen }: { command: Command; onOpen(): void }) {
  return (
    <button
      type="button"
      className="workspace-command-line"
      onClick={onOpen}
      data-state={command.state}
      data-analytics-private
    >
      <code title={command.command}>{command.command}</code>
      <span className="workspace-command-status">
        {command.state === 'running' && (
          <LoaderCircle size={12} className="spin" aria-hidden="true" />
        )}
        {commandStatus(command)}
      </span>
      <ChevronRight size={12} aria-hidden="true" />
    </button>
  );
}

function CommandOutput({ id }: { id: string }) {
  const data = usePageData<{ command: WorkspaceCommand }>(`/api/trust/commands/${id}`);
  if (data.error) return <Notice>{data.error}</Notice>;
  if (!data.data) return <Loading label={i18n.t('workspaceCommand.loadingOutput')} />;
  const { command } = data.data;
  return (
    <>
      <p
        className="workspace-command-result"
        data-state={command.state}
        data-exit={command.exitCode ?? ''}
      >
        {commandStatus(command)}
        {command.helper && <span>{i18n.t('workspaceCommand.helper')}</span>}
      </p>
      <pre
        className="workspace-command-code"
        tabIndex={0}
        aria-label={i18n.t('workspaceCommand.commandAria')}
      >
        <code>{command.command}</code>
      </pre>
      <h3 className="workspace-command-output-title">{i18n.t('workspaceCommand.savedOutput')}</h3>
      {command.output ? (
        <pre className="workspace-command-output" tabIndex={0}>
          {command.output}
        </pre>
      ) : (
        <p className="workspace-command-empty">
          {command.state === 'running'
            ? i18n.t('workspaceCommand.outputWhenEnded')
            : i18n.t('workspaceCommand.noOutput')}
        </p>
      )}
    </>
  );
}

export function WorkspaceCommandDialog({ id, onClose }: { id: string; onClose(): void }) {
  const opener = useRef(document.activeElement);
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent
        className="workspace-command-dialog"
        data-analytics-private
        finalFocus={() =>
          opener.current instanceof HTMLElement && opener.current.isConnected
            ? opener.current
            : true
        }
      >
        <DialogTitle>{i18n.t('workspaceCommand.title')}</DialogTitle>
        <DialogDescription>{i18n.t('workspaceCommand.description')}</DialogDescription>
        <CommandOutput id={id} />
      </DialogContent>
    </Dialog>
  );
}
