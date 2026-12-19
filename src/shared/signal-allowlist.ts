export const signalNumber = /^\+[1-9]\d{6,14}$/;
export const signalGroupId = /^group\.[A-Za-z0-9+/=_-]{1,100}$/;
export const signalAccountId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function signalAllowedSender(value: string) {
  const entry = value.trim();
  if (signalNumber.test(entry) || signalGroupId.test(entry)) return entry;
  const id = entry.toLowerCase();
  return signalAccountId.test(id) ? id : undefined;
}

export function signalAllowlist(values: (string | undefined)[]) {
  const entries: string[] = [];
  for (const value of values) {
    const entry = value && signalAllowedSender(value);
    if (entry && !entries.includes(entry)) entries.push(entry);
  }
  return entries;
}
