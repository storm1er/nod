export function localeRegion(value: string | null | undefined) {
  if (!value) return null;
  try {
    return new Intl.Locale(value).maximize().region ?? null;
  } catch {
    return null;
  }
}

function* regionCodes(preferred: string[]) {
  yield* preferred;
  for (let first = 65; first <= 90; first++) {
    for (let second = 65; second <= 90; second++) yield String.fromCharCode(first, second);
  }
}

export function* regionTimeZones(preferred: string[] = []) {
  const checked = new Set<string>();
  for (const code of regionCodes(preferred)) {
    if (checked.has(code) || code.length !== 2) continue;
    checked.add(code);
    const locale = new Intl.Locale(`und-${code}`) as Intl.Locale & {
      getTimeZones?: () => string[] | undefined;
      timeZones?: string[];
    };
    if (!locale.getTimeZones && !('timeZones' in locale)) return;
    const zones = locale.getTimeZones ? locale.getTimeZones() : locale.timeZones;
    yield [locale.region!, zones ?? []] as const;
  }
}

let timeZoneRegions: Map<string, string> | undefined;

export function timeZoneRegion(value: string) {
  try {
    value = new Intl.DateTimeFormat('en', { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
  if (value === 'UTC' || value.startsWith('Etc/')) return null;
  if (!timeZoneRegions) {
    timeZoneRegions = new Map();
    for (const [region, zones] of regionTimeZones()) {
      for (const zone of zones) timeZoneRegions.set(zone, region);
    }
  }
  return timeZoneRegions.get(value) ?? null;
}

export function formattingLocale(region: string | null, language = 'en') {
  const candidate = `${language}-${region ?? 'GB'}`;
  try {
    if (new Intl.DateTimeFormat(candidate).resolvedOptions().locale === candidate) return candidate;
  } catch {}
  return language === 'en' ? 'en-GB' : language;
}

export function clockOptions(
  locale: string,
  hourCycle: 'auto' | 'h12' | 'h23',
): Intl.DateTimeFormatOptions {
  const cycle =
    hourCycle === 'auto'
      ? new Intl.DateTimeFormat(locale, { hour: 'numeric' }).resolvedOptions().hourCycle
      : hourCycle;
  return {
    hour: cycle === 'h11' || cycle === 'h12' ? 'numeric' : '2-digit',
    minute: '2-digit',
    ...(hourCycle === 'auto' ? {} : { hourCycle }),
  };
}

export function localTimestamp(timeZone: string, at: Date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
      timeZoneName: 'longOffset',
    })
      .formatToParts(at)
      .map(({ type, value }) => [type, value]),
  );
  const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName!.slice(3);
  return `${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}${offset}`;
}
