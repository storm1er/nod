export const signalNumber = /^\+[1-9]\d{6,14}$/;
export const signalGroupId = /^group\.[A-Za-z0-9+/=_-]{1,100}$/;
export const signalAccountId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function signalAllowedSender(value: string) {
  const entry = value.trim();
  if (signalNumber.test(entry)) return entry;
  const id = entry.toLowerCase();
  return signalAccountId.test(id) ? id : undefined;
}

export function signalAllowlistInvalid(text: string | undefined) {
  return (text ?? '')
    .split('\n')
    .some(
      (value) => value.trim() && !signalAllowedSender(value) && !signalGroupId.test(value.trim()),
    );
}

export function signalAllowlist(values: (string | undefined)[]) {
  const entries: string[] = [];
  for (const value of values) {
    const entry = value && signalAllowedSender(value);
    if (entry && !entries.includes(entry)) entries.push(entry);
  }
  return entries;
}

export function signalOwners(allowlist: string[], marked: string | undefined) {
  const owners = signalAllowlist((marked ?? '').split('\n')).filter((entry) =>
    allowlist.includes(entry),
  );
  return owners.length ? owners : allowlist.slice(0, 1);
}
