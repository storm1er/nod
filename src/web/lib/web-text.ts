type Formatter = (key: string) => string;

let formatter: Formatter | undefined;

export function setWebTextFormatter(next: Formatter) {
  formatter = next;
}

export function webText(key: string, fallback: string) {
  const value = formatter?.(key);
  return value && value !== key ? value : fallback;
}
