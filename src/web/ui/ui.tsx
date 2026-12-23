import * as React from 'react';
import i18n from '../lib/i18n';
import { AlertDialog as AlertDialogPrimitive } from '@base-ui/react/alert-dialog';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { Popover } from '@base-ui/react/popover';
import { Toggle as TogglePrimitive } from '@base-ui/react/toggle';
import { ToggleGroup as ToggleGroupPrimitive } from '@base-ui/react/toggle-group';
import { LoaderCircle, Search, X } from './common-icons';
import { clsx as cn } from 'clsx';
import { useUnmountOnClose } from './unmount-on-close';
import { Button, Input } from './controls';
import './dialog.css';

export { Button, Field, Input, Notice } from './controls';

function useClosingRoot<Details>(
  open: boolean | undefined,
  onOpenChange: ((open: boolean, details: Details) => void) | undefined,
) {
  const actions = useUnmountOnClose(open);
  return {
    actionsRef: actions,
    onOpenChange(next: boolean, details: Details) {
      onOpenChange?.(next, details);
      if (!next && !(details as { isCanceled?: boolean }).isCanceled) actions.current?.unmount();
    },
  };
}

export function Dialog({ onOpenChange, ...props }: DialogPrimitive.Root.Props) {
  return <DialogPrimitive.Root {...props} {...useClosingRoot(props.open, onOpenChange)} />;
}

export function AlertDialog({ onOpenChange, ...props }: AlertDialogPrimitive.Root.Props) {
  return <AlertDialogPrimitive.Root {...props} {...useClosingRoot(props.open, onOpenChange)} />;
}

export function PopoverRoot({ onOpenChange, ...props }: Popover.Root.Props) {
  return <Popover.Root {...props} {...useClosingRoot(props.open, onOpenChange)} />;
}

export const AlertDialogTrigger = AlertDialogPrimitive.Trigger;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogTitle = DialogPrimitive.Title;
export const DialogDescription = DialogPrimitive.Description;
export const DialogClose = DialogPrimitive.Close;

function focusableFields(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLElement>('*')].filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(':disabled, input[type="hidden"]') &&
      element.getClientRects().length > 0 &&
      getComputedStyle(element).visibility !== 'hidden',
  );
}

function focusField(element: HTMLElement | undefined) {
  element?.focus({ preventScroll: true });
  if (element instanceof HTMLInputElement) element.select();
}

export function focusFirstField(container: HTMLElement | null) {
  if (!container) return true;
  if (container.contains(document.activeElement)) return false;
  const field = focusableFields(container).find((element) => element.tagName !== 'A');
  if (!field) return container;
  focusField(field);
  return false;
}

export function keepFocusInside(event: React.KeyboardEvent<HTMLElement>) {
  if (event.key !== 'Tab' || event.altKey || event.ctrlKey || event.metaKey) return;
  const fields = focusableFields(event.currentTarget);
  const edge = (event.shiftKey ? fields[0] : fields.at(-1)) ?? event.currentTarget;
  if (document.activeElement !== edge) return;
  event.preventDefault();
  focusField(event.shiftKey ? fields.at(-1) : fields[0]);
}

export function DialogContent({
  className,
  children,
  initialFocus,
  ...props
}: Omit<DialogPrimitive.Popup.Props, 'className' | 'ref'> & { className?: string }) {
  const popup = React.useRef<HTMLDivElement>(null);
  const keepFocus = React.useCallback((element: HTMLDivElement | null) => {
    popup.current = element;
    if (!element) return;
    const lost = (event: FocusEvent) => {
      const target = event.target as Element;
      queueMicrotask(() => {
        if (
          document.activeElement === document.body &&
          element.isConnected &&
          (!target.isConnected || !target.getClientRects().length)
        )
          element.focus({ preventScroll: true });
      });
    };
    element.addEventListener('focusout', lost, true);
    return () => element.removeEventListener('focusout', lost, true);
  }, []);
  return (
    <DialogPrimitive.Portal className="dialog-portal">
      <DialogPrimitive.Backdrop className="dialog-overlay" forceRender />
      <DialogPrimitive.Popup
        ref={keepFocus}
        className={cn('dialog-content', className)}
        initialFocus={(type) => {
          const target =
            typeof initialFocus === 'function'
              ? initialFocus(type)
              : typeof initialFocus === 'object'
                ? initialFocus.current
                : (initialFocus ?? true);
          return target === true || target === null ? focusFirstField(popup.current) : target;
        }}
        {...props}
      >
        {children}
        <DialogPrimitive.Close
          className="button button-ghost button-icon dialog-close"
          aria-label={i18n.t('close')}
        >
          <X size={16} />
        </DialogPrimitive.Close>
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  );
}

const popoverCollisionAvoidance = { fallbackAxisSide: 'none' } as const;

export function PopoverPositioner(props: Popover.Positioner.Props) {
  return (
    <Popover.Positioner
      collisionPadding={0}
      collisionAvoidance={popoverCollisionAvoidance}
      {...props}
    />
  );
}

export function SearchField({
  className,
  inputRef,
  onClear,
  clearLabel = i18n.t('clearSearch'),
  ...props
}: React.InputHTMLAttributes<HTMLInputElement> & {
  inputRef?: React.Ref<HTMLInputElement>;
  onClear?: () => void;
  clearLabel?: string;
}) {
  return (
    <div className={cn('search-field', className)}>
      <Search size={16} aria-hidden="true" />
      <Input ref={inputRef} {...props} />
      {onClear && props.value ? (
        <Button type="button" variant="ghost" size="icon" aria-label={clearLabel} onClick={onClear}>
          <X size={16} aria-hidden="true" />
        </Button>
      ) : null}
    </div>
  );
}
const ToggleGroupValue = React.createContext<readonly string[]>([]);

export function ToggleGroup<Value extends string>(props: ToggleGroupPrimitive.Props<Value>) {
  return (
    <ToggleGroupValue.Provider value={props.value ?? []}>
      <ToggleGroupPrimitive {...props} />
    </ToggleGroupValue.Provider>
  );
}

export function Toggle<Value extends string>(props: TogglePrimitive.Props<Value>) {
  const pressed = React.useContext(ToggleGroupValue);
  return (
    <TogglePrimitive
      {...props}
      data-composite-item-active={props.value && pressed.includes(props.value) ? '' : undefined}
    />
  );
}

export function Loading({ label = 'Loading…' }: { label?: string }) {
  const element = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    const page = element.current?.closest<HTMLElement>('.secondary-page');
    const shown = performance.now();
    return () => {
      if (!page || performance.now() - shown <= 300) return;
      page.dataset.reveal = 'true';
      setTimeout(() => delete page.dataset.reveal, 700);
    };
  }, []);
  return (
    <div className="loading" ref={element}>
      <span className="loading-ghost" aria-hidden="true">
        {[58, 44, 51].map((width) => (
          <span key={width} className="resource-row">
            <Skeleton className="ghost-icon" />
            <span className="skeleton-lines">
              <Skeleton style={{ width: `${width}%` }} />
              <Skeleton style={{ width: `${width - 20}%` }} />
            </span>
          </span>
        ))}
      </span>
      <span className="loading-label">
        <LoaderCircle size={16} className="spin" />
        <span>{label}</span>
      </span>
    </div>
  );
}

export function Skeleton({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
  return <span aria-hidden="true" className={cn('skeleton', className)} {...props} />;
}
