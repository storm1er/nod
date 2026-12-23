import * as React from 'react';
import i18n from '../lib/i18n';
import { Field as FieldPrimitive } from '@base-ui/react/field';
import { Input as InputPrimitive } from '@base-ui/react/input';
import { useRender } from '@base-ui/react/use-render';
import { cva, type VariantProps } from 'class-variance-authority';
import { clsx as cn } from 'clsx';
import { PasswordInput } from './password-input';
import { Tooltip, type TooltipProps } from './tooltip';
import { X } from './core-icons';

const buttonVariants = cva('button', {
  variants: {
    variant: {
      default: 'button-primary',
      secondary: 'button-secondary',
      ghost: 'button-ghost',
      outline: 'button-outline',
      destructive: 'button-destructive',
    },
    size: { default: 'button-default', sm: 'button-sm', icon: 'button-icon' },
  },
  defaultVariants: { variant: 'default', size: 'default' },
});

export function Button(
  options: useRender.ComponentProps<'button'> &
    VariantProps<typeof buttonVariants> & {
      shortcut?: string;
      tooltipSide?: TooltipProps['side'];
      tooltipDelay?: number;
    },
) {
  const { className, variant, size, render, title, shortcut, tooltipSide, tooltipDelay, ...props } =
    options;
  const control = useRender({
    render: render ?? <button />,
    props: { ...props, className: cn(buttonVariants({ variant, size }), className) },
  });
  if (!('title' in options)) return control;
  return (
    <Tooltip content={title} shortcut={shortcut} side={tooltipSide} delay={tooltipDelay}>
      {props.disabled && title && !render ? (
        <span className="tooltip-disabled-trigger" tabIndex={0}>
          {control}
        </span>
      ) : (
        control
      )}
    </Tooltip>
  );
}

const FieldContext = React.createContext<{ label?: string; hintId?: string }>({});

function fieldAria(
  props: { 'aria-label'?: string; 'aria-labelledby'?: string; 'aria-describedby'?: string },
  hintId: string | undefined,
) {
  return {
    ...(props['aria-label'] && !props['aria-labelledby'] && { 'aria-labelledby': undefined }),
    ...(hintId && {
      'aria-describedby': cn(props['aria-describedby'], hintId),
    }),
  };
}

export const Input = React.forwardRef<
  HTMLInputElement,
  React.InputHTMLAttributes<HTMLInputElement>
>(({ className, ...props }, ref) => {
  const { label, hintId } = React.useContext(FieldContext);
  const aria = fieldAria(props, hintId);
  return props.type === 'password' ? (
    <PasswordInput ref={ref} className={className} {...props} {...aria} revealLabel={label} />
  ) : (
    <InputPrimitive ref={ref} className={cn('input', className)} {...props} {...aria} />
  );
});
Input.displayName = 'Input';

export function Field({
  label,
  children,
  hint,
}: {
  label: string;
  children: React.ReactNode;
  hint?: string;
}) {
  const generatedHintId = React.useId();
  const hintId = hint ? generatedHintId : undefined;
  const context = React.useMemo(() => ({ label, hintId }), [label, hintId]);
  return (
    <FieldPrimitive.Root className="field">
      <FieldPrimitive.Label className="field-label">{label}</FieldPrimitive.Label>
      <FieldContext.Provider value={context}>
        {React.Children.map(children, (child) =>
          React.isValidElement<Record<string, string | undefined>>(child) &&
          (child.type === 'input' || child.type === 'textarea')
            ? React.createElement(InputPrimitive, {
                ...child.props,
                ...fieldAria(child.props, hintId),
                render: React.createElement(child.type),
              })
            : child,
        )}
      </FieldContext.Provider>
      {hint && (
        <FieldPrimitive.Description id={hintId} className="field-hint">
          {hint}
        </FieldPrimitive.Description>
      )}
    </FieldPrimitive.Root>
  );
}

export function Notice({
  children,
  kind = 'error',
  onDismiss,
}: {
  children: React.ReactNode;
  kind?: 'error' | 'info' | 'success';
  onDismiss?(): void;
}) {
  return (
    <div
      className={cn('notice', `notice-${kind}`, onDismiss && 'notice-dismissible')}
      role={kind === 'error' ? 'alert' : 'status'}
    >
      {children}
      {onDismiss && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="notice-dismiss"
          aria-label={i18n.t('dismissNotification')}
          onClick={onDismiss}
        >
          <X size={16} aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}
