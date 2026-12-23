import bgResources from './bg';
import csResources from './cs';
import daResources from './da';
import deResources from './de';
import elResources from './el';
import enResources from './en';
import esResources from './es';
import etResources from './et';
import fiResources from './fi';
import frResources from './fr';
import gaResources from './ga';
import heResources from './he';
import hrResources from './hr';
import huResources from './hu';
import itResources from './it';
import ltResources from './lt';
import lvResources from './lv';
import mtResources from './mt';
import nlResources from './nl';
import plResources from './pl';
import ptResources from './pt';
import roResources from './ro';
import skResources from './sk';
import slResources from './sl';
import svResources from './sv';

export type LanguageCode =
  | 'bg'
  | 'cs'
  | 'da'
  | 'de'
  | 'el'
  | 'en'
  | 'es'
  | 'et'
  | 'fi'
  | 'fr'
  | 'ga'
  | 'he'
  | 'hr'
  | 'hu'
  | 'it'
  | 'lt'
  | 'lv'
  | 'mt'
  | 'nl'
  | 'pl'
  | 'pt'
  | 'ro'
  | 'sk'
  | 'sl'
  | 'sv';
export type LanguageDirection = 'ltr' | 'rtl';

export interface Language {
  code: LanguageCode;
  name: string;
  dir: LanguageDirection;
}

export const fallbackLanguage: LanguageCode = 'en';

export const languages: Record<LanguageCode, Language> = {
  bg: { code: 'bg', name: 'Български', dir: 'ltr' },
  cs: { code: 'cs', name: 'Čeština', dir: 'ltr' },
  da: { code: 'da', name: 'Dansk', dir: 'ltr' },
  de: { code: 'de', name: 'Deutsch', dir: 'ltr' },
  el: { code: 'el', name: 'Ελληνικά', dir: 'ltr' },
  en: { code: 'en', name: 'English', dir: 'ltr' },
  es: { code: 'es', name: 'Español', dir: 'ltr' },
  et: { code: 'et', name: 'Eesti', dir: 'ltr' },
  fi: { code: 'fi', name: 'Suomi', dir: 'ltr' },
  fr: { code: 'fr', name: 'Français', dir: 'ltr' },
  ga: { code: 'ga', name: 'Gaeilge', dir: 'ltr' },
  he: { code: 'he', name: 'עברית', dir: 'rtl' },
  hr: { code: 'hr', name: 'Hrvatski', dir: 'ltr' },
  hu: { code: 'hu', name: 'Magyar', dir: 'ltr' },
  it: { code: 'it', name: 'Italiano', dir: 'ltr' },
  lt: { code: 'lt', name: 'Lietuvių', dir: 'ltr' },
  lv: { code: 'lv', name: 'Latviešu', dir: 'ltr' },
  mt: { code: 'mt', name: 'Malti', dir: 'ltr' },
  nl: { code: 'nl', name: 'Nederlands', dir: 'ltr' },
  pl: { code: 'pl', name: 'Polski', dir: 'ltr' },
  pt: { code: 'pt', name: 'Português', dir: 'ltr' },
  ro: { code: 'ro', name: 'Română', dir: 'ltr' },
  sk: { code: 'sk', name: 'Slovenčina', dir: 'ltr' },
  sl: { code: 'sl', name: 'Slovenščina', dir: 'ltr' },
  sv: { code: 'sv', name: 'Svenska', dir: 'ltr' },
};

export const translations: Record<LanguageCode, Record<string, object>> = {
  bg: bgResources,
  cs: csResources,
  da: daResources,
  de: deResources,
  el: elResources,
  en: enResources,
  es: esResources,
  et: etResources,
  fi: fiResources,
  fr: frResources,
  ga: gaResources,
  he: heResources,
  hr: hrResources,
  hu: huResources,
  it: itResources,
  lt: ltResources,
  lv: lvResources,
  mt: mtResources,
  nl: nlResources,
  pl: plResources,
  pt: ptResources,
  ro: roResources,
  sk: skResources,
  sl: slResources,
  sv: svResources,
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
