import i18next from 'i18next';
import ICU from 'i18next-icu';
import {
  fallbackLanguage,
  isLanguageCode,
  translations,
  type LanguageCode,
} from '../shared/locales/index.ts';

const instance = i18next.use(ICU);

void instance.init({
  resources: translations,
  lng: fallbackLanguage,
  fallbackLng: fallbackLanguage,
  supportedLngs: Object.keys(translations),
  nonExplicitSupportedLngs: true,
  defaultNS: 'common',
  ns: Object.keys(translations.en),
  interpolation: { escapeValue: false },
  i18nFormat: { requiresOtherClause: true },
});

export type ServerText = ReturnType<typeof instance.getFixedT>;

export function serverTexts(language: string | null | undefined): ServerText {
  return instance.getFixedT(isLanguageCode(language) ? language : fallbackLanguage);
}

let ownerLanguage: string | null = null;

export function setOwnerLanguage(language: string | null | undefined) {
  ownerLanguage = isLanguageCode(language) ? language : null;
}

export function ownerTextLanguage(): LanguageCode {
  return isLanguageCode(ownerLanguage) ? ownerLanguage : fallbackLanguage;
}

export function ownerFormatLocale(): string {
  const language = ownerTextLanguage();
  return language === 'en' ? 'en-GB' : language;
}

export function ownerText(): ServerText {
  return serverTexts(ownerLanguage);
}

export default instance;
