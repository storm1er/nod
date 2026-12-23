const modifiers = new Set(['alt', 'control', 'ctrl', 'meta', 'cmd', 'command', 'shift']);

export function isEnterKey(key: string | undefined) {
  const value = (key ?? '')
    .split('+')
    .filter((part) => !modifiers.has(part.toLowerCase()))
    .join('+');
  return ['enter', 'return', 'numpadenter', '\r', '\n'].includes(value.toLowerCase());
}

export function isTabKey(key: string | undefined) {
  const parts = (key ?? '').split('+').map((part) => part.toLowerCase());
  const base = parts.at(-1);
  return (base === 'tab' || base === '\t') && parts.slice(0, -1).every((part) => part === 'shift');
}
