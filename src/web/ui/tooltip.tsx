import {
  cloneElement,
  createContext,
  useContext,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from 'react';
import { Tooltip as TooltipPrimitive } from '@base-ui/react/tooltip';
import { useUnmountOnClose } from './unmount-on-close';
import './tooltip.css';

let closeActive: (() => void) | undefined;
const collisionAvoidance = { fallbackAxisSide: 'none' } as const;

export interface TooltipProps {
  content?: string;
  detail?: string;
  shortcut?: string;
  side?: 'top' | 'right' | 'bottom' | 'left';
  delay?: number;
  disabled?: boolean;
  children: ReactElement;
}

function useTooltipState(grouped: boolean, disabled = false) {
  const id = useId();
  const dismissed = useRef<string | null>(null);
  const [trigger, setTrigger] = useState<string | null>(null);
  const open = trigger !== null && !disabled;
  const actions = useUnmountOnClose(open);
  const close = useCallback(() => setTrigger(null), []);
  useLayoutEffect(() => {
    if (disabled) close();
  }, [disabled, close]);
  useEffect(
    () => () => {
      if (closeActive === close) closeActive = undefined;
    },
    [close],
  );
  function dismiss(target: string) {
    dismissed.current = target;
    close();
  }
  function reset(target: string) {
    if (dismissed.current === target) dismissed.current = null;
  }
  const root = {
    open,
    disabled,
    actionsRef: actions,
    onOpenChange(next: boolean, details: TooltipPrimitive.Root.ChangeEventDetails) {
      if (!next) {
        if (trigger && (details.reason === 'trigger-press' || details.reason === 'escape-key'))
          dismiss(trigger);
        else close();
        return;
      }
      const target = grouped ? details.trigger?.id : id;
      if (!target || disabled || dismissed.current === target) return;
      if (closeActive !== close) closeActive?.();
      closeActive = close;
      setTrigger(target);
    },
  };
  return { id, trigger, dismiss, reset, root };
}

const Group = createContext<ReturnType<typeof useTooltipState> | null>(null);

export function TooltipGroup({ children }: { children: ReactNode }) {
  const group = useTooltipState(true);
  return (
    <Group.Provider value={group}>
      <TooltipPrimitive.Root<string> {...group.root} triggerId={group.trigger}>
        {({ payload }) => (
          <>
            {children}
            {payload && group.trigger && <TooltipPopup id={group.id} content={payload} />}
          </>
        )}
      </TooltipPrimitive.Root>
    </Group.Provider>
  );
}

export function TooltipTrigger({ content, children }: { content: string; children: ReactElement }) {
  const id = useId();
  const group = useContext(Group)!;
  return (
    <TooltipPrimitive.Trigger
      id={id}
      delay={500}
      payload={content}
      aria-describedby={group.trigger === id ? group.id : undefined}
      render={children}
      onPointerLeave={() => group.reset(id)}
      onBlur={() => group.reset(id)}
      onKeyDown={(event) => {
        if (['Enter', ' ', 'Tab'].includes(event.key)) group.dismiss(id);
      }}
    />
  );
}

export function Tooltip({
  content,
  detail,
  shortcut,
  side = 'top',
  delay = 500,
  disabled = false,
  children,
}: TooltipProps) {
  const { id, root, reset, dismiss } = useTooltipState(false, disabled || !content);
  const child = children as ReactElement<{ title?: string; 'aria-describedby'?: string }>;
  const description = [child.props['aria-describedby'], root.open ? id : undefined]
    .filter(Boolean)
    .join(' ');
  return (
    <TooltipPrimitive.Root {...root}>
      <TooltipPrimitive.Trigger
        delay={delay}
        render={cloneElement(child, {
          title: undefined,
          'aria-describedby': description || undefined,
        })}
        onPointerLeave={() => reset(id)}
        onBlur={() => reset(id)}
        onKeyDown={(event) => {
          if (['Enter', ' ', 'Tab'].includes(event.key)) dismiss(id);
        }}
      />
      {content && (
        <TooltipPopup id={id} content={content} detail={detail} shortcut={shortcut} side={side} />
      )}
    </TooltipPrimitive.Root>
  );
}

function TooltipPopup({
  id,
  content,
  detail,
  shortcut,
  side = 'top',
}: Omit<TooltipProps, 'children'> & { id: string }) {
  return (
    <TooltipPrimitive.Portal>
      <TooltipPrimitive.Positioner
        className="tooltip-positioner"
        side={side}
        sideOffset={8}
        collisionPadding={8}
        collisionAvoidance={collisionAvoidance}
      >
        <TooltipPrimitive.Popup
          id={id}
          role="tooltip"
          className={detail === undefined ? 'tooltip-surface tooltip' : 'tooltip tooltip-card'}
          data-analytics-private
        >
          {detail === undefined ? (
            <span className="tooltip-label">{content}</span>
          ) : (
            <>
              <strong className="tooltip-card-title">{content}</strong>
              {detail && <span className="tooltip-card-detail">{detail}</span>}
            </>
          )}
          {shortcut && <kbd>{shortcut}</kbd>}
        </TooltipPrimitive.Popup>
      </TooltipPrimitive.Positioner>
    </TooltipPrimitive.Portal>
  );
}
