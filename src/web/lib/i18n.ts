import i18next from 'i18next';
import { setWebTextFormatter } from './web-text';
import ICU from 'i18next-icu';
import { initReactI18next } from 'react-i18next';
import {
  fallbackLanguage,
  isLanguageCode,
  languageDir,
  languages,
  resolveLanguage,
  translations,
  type LanguageCode,
} from '../../shared/locales';

const storedKey = 'nod.language';

function storedLanguage(): string | null {
  try {
    return localStorage.getItem(storedKey);
  } catch {
    return null;
  }
}

function storeLanguage(code: LanguageCode | null) {
  try {
    if (code) localStorage.setItem(storedKey, code);
    else localStorage.removeItem(storedKey);
  } catch {}
}

function browserLanguages(): string[] {
  if (typeof window === 'undefined') return [];
  const nav = window.navigator;
  if (!nav) return [];
  return [...(nav.languages ?? []), ...(nav.language ? [nav.language] : [])];
}

function initialLanguage(): LanguageCode {
  const stored = storedLanguage();
  if (isLanguageCode(stored)) return stored;
  return resolveLanguage(browserLanguages()) ?? fallbackLanguage;
}

export function currentLanguage(): LanguageCode {
  const active = i18next.resolvedLanguage;
  return isLanguageCode(active) ? active : initialLanguage();
}

export function currentDirection() {
  return languageDir(currentLanguage());
}

export function detectSystemLanguage(): LanguageCode | null {
  return resolveLanguage(browserLanguages());
}

export function languageName(code: string): string {
  return isLanguageCode(code) ? languages[code].name : code;
}

function applyDocumentLanguage() {
  if (typeof document === 'undefined') return;
  document.documentElement.lang = currentLanguage();
  document.documentElement.dir = currentDirection();
}

const instance = i18next.use(ICU).use(initReactI18next);

void instance.init({
  resources: translations,
  lng: initialLanguage(),
  fallbackLng: fallbackLanguage,
  supportedLngs: Object.keys(translations),
  nonExplicitSupportedLngs: true,
  defaultNS: 'common',
  ns: Object.keys(translations.en),
  interpolation: { escapeValue: false },
  i18nFormat: { requiresOtherClause: true },
});

instance.on('languageChanged', applyDocumentLanguage);
applyDocumentLanguage();

if (typeof window !== 'undefined')
  window.addEventListener('storage', (event) => {
    if (event.key !== storedKey) return;
    const stored = event.newValue;
    if (stored === null)
      void instance.changeLanguage(resolveLanguage(browserLanguages()) ?? fallbackLanguage);
    else if (isLanguageCode(stored) && stored !== currentLanguage())
      void instance.changeLanguage(stored);
  });

export function setUiLanguage(code: LanguageCode | null) {
  storeLanguage(code);
  const target = code ?? resolveLanguage(browserLanguages()) ?? fallbackLanguage;
  if (target !== currentLanguage()) void instance.changeLanguage(target);
  else applyDocumentLanguage();
}

export function syncUiLanguage(preference: string | null | undefined) {
  if (preference === undefined) return;
  const code = isLanguageCode(preference) ? preference : null;
  storeLanguage(code);
  const target = code ?? resolveLanguage(browserLanguages()) ?? fallbackLanguage;
  if (target !== currentLanguage()) void instance.changeLanguage(target);
}

setWebTextFormatter((key) => instance.t(key));

export default instance;
