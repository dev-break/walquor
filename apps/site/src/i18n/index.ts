import { en } from './en';
import { kk } from './kk';
import { ru } from './ru';

/** English has no prefix in the address. */
export const LANGUAGES = [
  ['en', 'English'],
  ['ru', 'Русский'],
  ['kk', 'Қазақша'],
] as const;
export type Language = (typeof LANGUAGES)[number][0];
export const texts = { en, ru, kk };
export const languageOf = (param: string | undefined) => (param ?? 'en') as Language;
export const prefix = (language: Language) => (language === 'en' ? '' : `/${language}`);
/** One set of static paths for each language. */
export const languagePaths = () =>
  LANGUAGES.map(([l]) => ({ params: { language: l === 'en' ? undefined : l } }));
