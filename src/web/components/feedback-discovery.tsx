import { useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Popover } from '@base-ui/react/popover';
import { Bug, X } from '../ui/common-icons';
import { BrandMark } from './brand';
import { Button, PopoverPositioner } from '../ui/ui';
import { useUnmountOnClose } from '../ui/unmount-on-close';
import './feedback-discovery.css';

export function FeedbackLauncher({
  onFeedback,
  onDismissDiscovery,
}: {
  onFeedback(): void;
  onDismissDiscovery?(): void;
}) {
  const { t } = useTranslation('common');
  const launcher = useRef<HTMLButtonElement>(null);
  const hint = useRef<HTMLDivElement>(null);
  const title = useId();
  const description = useId();
  const shown = !!onDismissDiscovery;
  const actions = useUnmountOnClose(shown);

  return (
    <>
      <Button
        ref={launcher}
        id="feedback-launcher"
        type="button"
        variant="ghost"
        size="icon"
        className="chat-report-button"
        aria-label={t('feedback.reportBug')}
        title={t('feedback.reportBug')}
        aria-describedby={shown ? description : undefined}
        data-discovery={shown || undefined}
        onClick={() => {
          launcher.current?.focus({ preventScroll: true });
          onFeedback();
        }}
      >
        <Bug size={16} aria-hidden="true" />
      </Button>
      <Popover.Root
        open={shown}
        actionsRef={actions}
        onOpenChange={(open, details) => {
          details.cancel();
          details.allowPropagation();
          if (open || details.reason !== 'escape-key' || details.event.defaultPrevented) return;
          const active = document.activeElement;
          if (!hint.current?.contains(active) && active !== launcher.current) return;
          if (document.querySelector('[role="dialog"], [role="alertdialog"], dialog[open]')) return;
          if (hint.current?.contains(active)) launcher.current?.focus({ preventScroll: true });
          onDismissDiscovery?.();
        }}
      >
        <Popover.Portal>
          <PopoverPositioner
            className="feedback-discovery-positioner"
            anchor={launcher}
            align="end"
            sideOffset={6}
            collisionPadding={12}
            arrowPadding={11}
          >
            <Popover.Popup
              ref={hint}
              render={<aside />}
              role="complementary"
              aria-labelledby={title}
              className="feedback-discovery-hint"
              initialFocus={false}
              finalFocus={false}
            >
              <Popover.Arrow className="feedback-discovery-arrow" />
              <div className="feedback-discovery-heading">
                <BrandMark small />
                <h2 id={title}>{t('feedback.helpShapeNod')}</h2>
              </div>
              <p id={description}>{t('feedback.hintBody')}</p>
              <button
                type="button"
                className="feedback-discovery-dismiss"
                aria-label={t('feedback.dismissHint')}
                onClick={() => {
                  onDismissDiscovery?.();
                  launcher.current?.focus({ preventScroll: true });
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </Popover.Popup>
          </PopoverPositioner>
        </Popover.Portal>
      </Popover.Root>
    </>
  );
}
