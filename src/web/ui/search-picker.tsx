import { useCallback, useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { Combobox } from '@base-ui/react/combobox';
import { actionMenuTabTarget } from './action-menu';
import { Check, ChevronDown } from './icons';
import { Button, SearchField } from './ui';
import { Tooltip } from './tooltip';
import { useUnmountOnClose } from './unmount-on-close';
import './search-picker.css';

function searchText(value: string) {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[_/]+/g, ' ')
    .toLowerCase();
}

export interface PickerOption {
  value: string;
  label: string;
  keywords?: string;
}

interface PickerLabels {
  choose: string;
  search: string;
  placeholder: string;
  clear: string;
  list: string;
  empty: string;
}

type SearchPickerProps = {
  options: PickerOption[];
  labels: PickerLabels;
  disabled?: boolean;
  labelledBy?: string;
  className?: string;
  icon?: ReactNode;
} & (
  | { multiple?: false; value: string; onChange(value: string): void }
  | { multiple: true; value: string[]; triggerLabel: string; onChange(value: string[]): void }
);

export function SearchPicker(props: SearchPickerProps) {
  const { options: choices, labels, disabled = false, labelledBy, className = '', icon } = props;
  const selectedValues = props.multiple ? props.value : [props.value];
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const tabTarget = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(false);
  const actions = useUnmountOnClose(open);
  const id = useId();
  const values = useMemo(() => choices.map((choice) => choice.value), [choices]);
  const labelOf = useCallback(
    (option: string) => choices.find((choice) => choice.value === option)?.label ?? option,
    [choices],
  );
  const label = props.multiple ? props.triggerLabel : labelOf(props.value);
  const matches = useCallback(
    (option: string, input: string) => {
      const choice = choices.find((entry) => entry.value === option);
      const text = searchText(`${option} ${choice?.label ?? ''} ${choice?.keywords ?? ''}`);
      return searchText(input)
        .trim()
        .split(/\s+/)
        .filter(Boolean)
        .every((word) => text.includes(word));
    },
    [choices],
  );
  const changeOpen = (next: boolean) => {
    setOpen(next);
    if (next) {
      tabTarget.current = null;
      setQuery('');
    }
  };
  useEffect(() => {
    if (disabled) setOpen(false);
    if (open || disabled || !restoreFocus.current) return;
    const frame = requestAnimationFrame(() => {
      restoreFocus.current = false;
      if (document.activeElement === document.body) trigger.current?.focus({ preventScroll: true });
    });
    return () => cancelAnimationFrame(frame);
  }, [open, disabled]);
  return (
    <Combobox.Root<string, boolean | undefined>
      items={values}
      multiple={props.multiple}
      value={props.value}
      onValueChange={(next) => {
        if (props.multiple) props.onChange(Array.isArray(next) ? next : []);
        else if (typeof next === 'string') {
          restoreFocus.current = true;
          props.onChange(next);
        }
      }}
      inputValue={query}
      onInputValueChange={(next, details) => {
        if (details.reason !== 'item-press' && details.reason !== 'input-clear') setQuery(next);
      }}
      filter={matches}
      itemToStringLabel={labelOf}
      autoHighlight
      open={open}
      onOpenChange={(next) => {
        changeOpen(next);
        if (!next) actions.current?.unmount();
      }}
      actionsRef={actions}
      modal
      disabled={disabled}
    >
      <Tooltip content={label}>
        <Combobox.Trigger
          ref={trigger}
          role={undefined}
          className={`search-picker-trigger ${props.multiple ? 'button button-outline' : 'input select-trigger'} ${className}`}
          aria-labelledby={labelledBy ? `${labelledBy} ${id}-value` : undefined}
          aria-label={
            labelledBy
              ? undefined
              : `${label}${props.multiple && props.value.length ? ` (${props.value.length})` : ''}`
          }
          data-filtered={(props.multiple && props.value.length > 0) || undefined}
          onKeyDown={(event) => {
            if (event.key.length === 1 && event.key !== ' ') event.preventBaseUIHandler();
          }}
        >
          {icon}
          <span id={`${id}-value`}>{label}</span>
          {props.multiple && props.value.length > 0 && (
            <span className="search-picker-count" aria-hidden="true">
              {props.value.length}
            </span>
          )}
          <ChevronDown size={12} aria-hidden="true" />
        </Combobox.Trigger>
      </Tooltip>
      <Combobox.Portal>
        <Combobox.Backdrop className="search-picker-backdrop" />
        <Combobox.Positioner
          className="search-picker-positioner"
          align="end"
          sideOffset={7}
          collisionPadding={12}
        >
          <Combobox.Popup
            className="search-picker-panel menu"
            data-multiple={props.multiple || undefined}
            aria-label={labels.choose}
            finalFocus={() => {
              const target = tabTarget.current;
              if (target?.isConnected) return target;
              if (!trigger.current?.disabled) return trigger.current ?? false;
              restoreFocus.current = true;
              return false;
            }}
            onKeyDown={(event) => {
              if (
                event.key !== 'Tab' ||
                event.defaultPrevented ||
                event.nativeEvent.isComposing ||
                event.altKey ||
                event.ctrlKey ||
                event.metaKey
              )
                return;
              const panel = event.currentTarget;
              const inside = [...panel.querySelectorAll<HTMLElement>('input,button')].filter(
                (candidate) => candidate.tabIndex >= 0 && !candidate.matches(':disabled'),
              );
              const target = event.target as HTMLElement;
              const boundary = event.shiftKey ? inside[0] : inside.at(-1);
              if (target !== boundary) return;
              event.preventDefault();
              tabTarget.current = actionMenuTabTarget(trigger.current, event.shiftKey, panel);
              changeOpen(false);
            }}
          >
            <Combobox.Input
              ref={search}
              render={
                <SearchField
                  className="search-picker-search"
                  clearLabel={labels.clear}
                  onClear={() => {
                    setQuery('');
                    search.current?.focus({ preventScroll: true });
                  }}
                />
              }
              aria-label={labels.search}
              autoComplete="off"
              spellCheck={false}
              placeholder={labels.placeholder}
              onKeyDown={(event) => {
                if (
                  event.key !== 'Enter' ||
                  event.currentTarget.hasAttribute('aria-activedescendant')
                )
                  return;
                event.preventDefault();
                event.preventBaseUIHandler();
              }}
            />
            <Combobox.List className="search-picker-options" aria-label={labels.list}>
              {(value: string) => (
                <Combobox.Item
                  key={value}
                  value={value}
                  nativeButton
                  tabIndex={-1}
                  render={<button type="button" />}
                  className="menu-item search-picker-option"
                >
                  {props.multiple && (
                    <span className="search-picker-checkbox" aria-hidden="true">
                      {selectedValues.includes(value) && <Check size={12} />}
                    </span>
                  )}
                  <span className="search-picker-option-label">{labelOf(value)}</span>
                  {!props.multiple && selectedValues.includes(value) && (
                    <Check size={16} aria-hidden="true" />
                  )}
                </Combobox.Item>
              )}
            </Combobox.List>
            <Combobox.Empty className="search-picker-empty">{labels.empty}</Combobox.Empty>
            {props.multiple && (
              <div className="search-picker-actions">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={!props.value.length}
                  onClick={() => {
                    props.onChange([]);
                    search.current?.focus({ preventScroll: true });
                  }}
                >
                  Clear all
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => changeOpen(false)}
                >
                  Done
                </Button>
              </div>
            )}
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}
