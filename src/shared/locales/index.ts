import enResources from './en';
import frResources from './fr';

export type LanguageCode = 'en' | 'fr';
export type LanguageDirection = 'ltr' | 'rtl';

export interface Language {
  code: LanguageCode;
  name: string;
  dir: LanguageDirection;
}

export const fallbackLanguage: LanguageCode = 'en';

export const languages: Record<LanguageCode, Language> = {
  en: { code: 'en', name: 'English', dir: 'ltr' },
  fr: { code: 'fr', name: 'Français', dir: 'ltr' },
};

export const translations: Record<LanguageCode, Record<string, object>> = {
  en: enResources,
  fr: frResources,
};

export function isLanguageCode(value: unknown): value is LanguageCode {
  return typeof value === 'string' && Object.hasOwn(languages, value);
}

export function languageDir(code: string | null | undefined): LanguageDirection {
  return isLanguageCode(code) ? languages[code].dir : 'ltr';
}

export function resolveLanguage(candidates: Iterable<string>): LanguageCode | null {
  const bases: LanguageCode[] = [];
  for (const candidate of candidates) {
    const value = String(candidate).toLowerCase();
    if (isLanguageCode(value)) return value;
    const base = value.split('-')[0];
    if (isLanguageCode(base)) bases.push(base);
  }
  return bases[0] ?? null;
}
