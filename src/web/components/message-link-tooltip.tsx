import { useId, useRef, useState, type ComponentProps } from 'react';
import { PreviewCard } from '@base-ui/react/preview-card';
import { post } from '../lib/api';
import { ArrowUpRight } from '../ui/common-icons';
import { useUnmountOnClose } from '../ui/unmount-on-close';
import './message-link-tooltip.css';

const collisionAvoidance = { fallbackAxisSide: 'none' } as const;

function opened(url: string, source: 'text' | 'tooltip') {
  void post('/api/link-preview/opened', { url, source }).catch(() => undefined);
}

export function useMessageLinkPreview() {
  const [handle] = useState(() => PreviewCard.createHandle<string>());
  return { handle, id: useId() };
}

type LinkPreview = ReturnType<typeof useMessageLinkPreview>;

export function MessageExternalLink({
  preview,
  href,
  ...props
}: Omit<ComponentProps<'a'>, 'href'> & { preview: LinkPreview; href: string }) {
  return (
    <PreviewCard.Trigger
      {...props}
      href={href}
      handle={preview.handle}
      payload={href}
      delay={100}
      closeDelay={250}
      onClick={() => {
        opened(href, 'text');
        preview.handle.close();
      }}
      render={({ children, ...triggerProps }, state) => (
        <a {...triggerProps} aria-describedby={state.open ? preview.id : undefined}>
          {children}
        </a>
      )}
    />
  );
}

export function MessageLinkTooltip({ preview }: { preview: LinkPreview }) {
  const [shown, setShown] = useState<{ open: boolean; trigger: string | null }>({
    open: false,
    trigger: null,
  });
  const card = useRef<HTMLDivElement>(null);
  const actions = useUnmountOnClose(shown.open);
  return (
    <PreviewCard.Root
      handle={preview.handle}
      open={shown.open}
      triggerId={shown.trigger}
      actionsRef={actions}
      onOpenChange={(open, details) => {
        const trigger = details.trigger?.id ?? shown.trigger;
        if (
          !open &&
          details.reason === 'escape-key' &&
          card.current?.contains(document.activeElement) &&
          trigger
        )
          document.getElementById(trigger)?.focus();
        setShown({ open, trigger });
        if (!open) actions.current?.unmount();
      }}
    >
      {({ payload }) =>
        payload && (
          <PreviewCard.Portal>
            <PreviewCard.Positioner
              className="message-link-positioner"
              side="top"
              align="start"
              sideOffset={6}
              collisionPadding={8}
              collisionAvoidance={collisionAvoidance}
            >
              <PreviewCard.Popup
                ref={card}
                id={preview.id}
                data-analytics-private
                className="tooltip-surface message-link-tooltip"
                render={
                  <a
                    href={payload}
                    target="_blank"
                    rel="noopener noreferrer"
                    referrerPolicy="no-referrer"
                    tabIndex={-1}
                    onClick={() => opened(payload, 'tooltip')}
                  />
                }
              >
                <span>{payload}</span>
                <ArrowUpRight size={14} />
              </PreviewCard.Popup>
            </PreviewCard.Positioner>
          </PreviewCard.Portal>
        )
      }
    </PreviewCard.Root>
  );
}
