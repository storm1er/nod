import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentProps,
  type KeyboardEvent,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Menu } from '@base-ui/react/menu';
import { clsx as cn } from 'clsx';
import { useUnmountOnClose } from './unmount-on-close';
import './action-menu.css';

const collisionAvoidance = { fallbackAxisSide: 'none' } as const;

export function actionMenuTabTarget(
  trigger: HTMLElement | null | undefined,
  backward: boolean,
  menu: HTMLElement | null | undefined,
) {
  if (!trigger) return null;
  const scope = trigger.closest('[role="dialog"],[role="alertdialog"]') ?? document.body;
  const items = Array.from(
    scope.querySelectorAll<HTMLElement>('button,a[href],input,select,textarea,[tabindex]'),
  ).filter(
    (item) =>
      item.tabIndex >= 0 &&
      !item.matches(':disabled') &&
      !item.hasAttribute('data-base-ui-focus-guard') &&
      !item.closest('[hidden],[inert]') &&
      !menu?.contains(item) &&
      item.getClientRects().length > 0 &&
      getComputedStyle(item).visibility !== 'hidden',
  );
  const index = items.indexOf(trigger);
  return items[index + (backward ? -1 : 1)] ?? trigger;
}

export function focusMenuItem(item: HTMLElement | null | undefined) {
  item?.focus({ preventScroll: true });
  item?.scrollIntoView?.({ block: 'nearest' });
}

export function useActionMenu({
  open,
  onOpenChange,
  control,
  restoreFocus,
  onOpened,
}: {
  open: boolean;
  onOpenChange(open: boolean): void;
  control(): HTMLElement | null | undefined;
  restoreFocus?(): boolean;
  onOpened?(popup: HTMLDivElement): void;
}) {
  const popup = useRef<HTMLDivElement>(null);
  const returnFocus = useRef(true);
  const tabTarget = useRef<HTMLElement | null>(null);
  const change = useRef(onOpenChange);
  change.current = onOpenChange;
  const actions = useUnmountOnClose(open);
  useLayoutEffect(() => {
    if (!open) return;
    returnFocus.current = true;
    tabTarget.current = null;
    const blur = () => {
      returnFocus.current = false;
      change.current(false);
    };
    window.addEventListener('blur', blur);
    return () => window.removeEventListener('blur', blur);
  }, [open]);
  return {
    root: {
      open,
      modal: false,
      actionsRef: actions,
      onOpenChange(next: boolean, details: Menu.Root.ChangeEventDetails) {
        if (!next && (details.reason === 'outside-press' || details.reason === 'focus-out'))
          returnFocus.current = false;
        change.current(next);
        if (!next) actions.current?.unmount();
      },
      onOpenChangeComplete(next: boolean) {
        if (next && popup.current) onOpened?.(popup.current);
      },
    },
    popup: {
      ref: popup,
      finalFocus() {
        if (!returnFocus.current || restoreFocus?.() === false) return false;
        const active = document.activeElement;
        if (active && active !== document.body && !popup.current?.contains(active)) return false;
        const target = tabTarget.current;
        return target?.isConnected ? target : (control() ?? false);
      },
      onKeyDownCapture(event: KeyboardEvent<HTMLDivElement>) {
        if (
          event.key !== 'Tab' ||
          event.altKey ||
          event.ctrlKey ||
          event.metaKey ||
          event.nativeEvent.isComposing
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        tabTarget.current = actionMenuTabTarget(control(), event.shiftKey, popup.current);
        change.current(false);
      },
    },
  };
}

export function ActionMenuPopup({
  menu,
  label,
  className,
  positionerClassName,
  align = 'end',
  side = 'bottom',
  sideOffset = 8,
  anchor,
  search,
  children,
  ...props
}: Omit<Menu.Popup.Props, 'className' | 'finalFocus' | 'ref' | 'onKeyDownCapture'> & {
  menu: ReturnType<typeof useActionMenu>;
  label: string;
  className?: string;
  positionerClassName?: string;
  align?: Menu.Positioner.Props['align'];
  side?: Menu.Positioner.Props['side'];
  sideOffset?: number;
  anchor?: Menu.Positioner.Props['anchor'];
  search?: ReactElement;
}) {
  return (
    <Menu.Portal>
      <Menu.Positioner
        className={cn('action-menu-positioner', positionerClassName)}
        align={align}
        side={side}
        sideOffset={sideOffset}
        collisionPadding={12}
        collisionAvoidance={collisionAvoidance}
        anchor={anchor}
      >
        <Menu.Popup
          {...props}
          {...menu.popup}
          role={search ? 'dialog' : 'menu'}
          aria-label={label}
          className={cn('menu action-menu-surface', className)}
        >
          {search}
          {search ? (
            <div className="menu-list" role="menu" aria-label={label}>
              {children}
            </div>
          ) : (
            children
          )}
        </Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  );
}

export function ActionMenuItem({
  className,
  checked,
  destructive,
  textValue,
  disabled,
  'aria-disabled': ariaDisabled,
  ...props
}: ComponentProps<'button'> & {
  checked?: boolean;
  destructive?: boolean;
  textValue?: string;
}) {
  return (
    <Menu.Item
      nativeButton
      disabled={Boolean(disabled) || ariaDisabled === true || ariaDisabled === 'true'}
      label={textValue}
      closeOnClick={false}
      render={
        <button
          type="button"
          {...props}
          role={checked === undefined ? 'menuitem' : 'menuitemradio'}
          aria-checked={checked}
          data-destructive={destructive || undefined}
          className={cn('action-menu-item', className)}
        />
      }
    />
  );
}

export function ActionMenu({
  label,
  trigger,
  children,
  open: controlledOpen,
  onOpenChange,
  disabled = false,
  align = 'end',
  side = 'bottom',
  matchTriggerWidth = false,
  className,
  contentClassName,
  finalFocus,
}: {
  label: string;
  trigger: ReactElement;
  children: ReactNode | ((close: () => void) => ReactNode);
  open?: boolean;
  onOpenChange?(open: boolean): void;
  disabled?: boolean;
  align?: 'start' | 'center' | 'end';
  side?: 'top' | 'right' | 'bottom' | 'left';
  matchTriggerWidth?: boolean;
  className?: string;
  contentClassName?: string;
  finalFocus?(): boolean;
}) {
  const [localOpen, setLocalOpen] = useState(false);
  const open = controlledOpen ?? localOpen;
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingFocus = useRef(false);
  const changeOpen = (next: boolean) => {
    if (next && disabled) return;
    if (controlledOpen === undefined) setLocalOpen(next);
    onOpenChange?.(next);
  };
  const menu = useActionMenu({
    open,
    onOpenChange: changeOpen,
    control: () => triggerRef.current,
    restoreFocus() {
      if (finalFocus?.() === false) return false;
      if (!triggerRef.current?.disabled) return true;
      pendingFocus.current = true;
      return false;
    },
    onOpened: (popup) =>
      focusMenuItem(popup.querySelector<HTMLElement>('[aria-checked="true"]:not([data-disabled])')),
  });
  useEffect(() => {
    if (disabled && open) changeOpen(false);
    if (!disabled && pendingFocus.current) {
      pendingFocus.current = false;
      if (document.activeElement === document.body)
        triggerRef.current?.focus({ preventScroll: true });
    }
  }, [disabled, open]);
  return (
    <Menu.Root {...menu.root} disabled={disabled}>
      <span
        className={cn('action-menu-root', className)}
        data-match-trigger={matchTriggerWidth || undefined}
      >
        <Menu.Trigger render={trigger} ref={triggerRef} aria-label={label} />
      </span>
      <ActionMenuPopup
        menu={menu}
        label={label}
        align={align}
        side={side}
        className={contentClassName}
        data-match-trigger={matchTriggerWidth || undefined}
      >
        {typeof children === 'function' ? children(() => changeOpen(false)) : children}
      </ActionMenuPopup>
    </Menu.Root>
  );
}
