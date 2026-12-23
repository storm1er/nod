import { Checkbox as CheckboxPrimitive } from '@base-ui/react/checkbox';
import { Switch as SwitchPrimitive } from '@base-ui/react/switch';
import { clsx as cn } from 'clsx';
import { Check } from './icons';

export function Switch({
  className,
  ...props
}: Omit<SwitchPrimitive.Root.Props, 'className' | 'render' | 'nativeButton' | 'checked'> & {
  className?: string;
  checked: boolean;
  onCheckedChange(checked: boolean): void;
}) {
  return (
    <SwitchPrimitive.Root
      {...props}
      nativeButton
      render={<button />}
      className={cn('switch', className)}
    >
      <SwitchPrimitive.Thumb />
    </SwitchPrimitive.Root>
  );
}
export function Checkbox({
  className,
  ...props
}: Omit<CheckboxPrimitive.Root.Props, 'className'> & { className?: string }) {
  return (
    <CheckboxPrimitive.Root {...props} className={cn('checkbox', className)}>
      <CheckboxPrimitive.Indicator>
        <Check size={12} />
      </CheckboxPrimitive.Indicator>
    </CheckboxPrimitive.Root>
  );
}
