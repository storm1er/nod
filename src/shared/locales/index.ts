import enResources from './en';
import frResources from './fr';
import heResources from './he';
import nlResources from './nl';

export type LanguageCode = 'en' | 'fr' | 'he' | 'nl';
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
  he: { code: 'he', name: 'עברית', dir: 'rtl' },
  nl: { code: 'nl', name: 'Nederlands', dir: 'ltr' },
};

export const translations: Record<LanguageCode, Record<string, object>> = {
  en: enResources,
  fr: frResources,
  he: heResources,
  nl: nlResources,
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
