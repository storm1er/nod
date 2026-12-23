import { Tabs as TabsPrimitive } from '@base-ui/react/tabs';
import type { ComponentProps, ReactNode } from 'react';
import { clsx as cn } from 'clsx';
import './tabs.css';

export function Tabs<Value extends string>({
  id,
  panelId,
  label,
  items,
  value,
  onValueChange,
  variant = 'pills',
  size = 'default',
  className,
  ...props
}: Omit<ComponentProps<'div'>, 'children'> & {
  id: string;
  panelId: string;
  label: string;
  items: readonly { value: Value; label: ReactNode; count?: number; disabled?: boolean }[];
  value: Value;
  onValueChange(value: NoInfer<Value>): boolean | void;
  variant?: 'pills' | 'underline';
  size?: 'default' | 'compact';
  className?: string;
}) {
  return (
    <TabsPrimitive.Root
      className="tabs-root"
      value={value}
      onValueChange={(next: Value, details) => {
        if (onValueChange(next) === false) details.cancel();
      }}
    >
      <TabsPrimitive.List
        {...props}
        activateOnFocus
        className={cn('tabs', `tabs-${variant}`, size === 'compact' && 'tabs-compact', className)}
        aria-label={label}
      >
        {items.map((item) => (
          <TabsPrimitive.Tab
            key={item.value}
            id={`${id}-${item.value}`}
            value={item.value}
            disabled={item.disabled}
            className="tabs-tab"
            aria-controls={panelId}
          >
            {item.label}
            {item.count !== undefined && <span className="tabs-count">{item.count}</span>}
          </TabsPrimitive.Tab>
        ))}
      </TabsPrimitive.List>
    </TabsPrimitive.Root>
  );
}
