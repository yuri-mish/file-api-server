/**
 * Перелік мов — спільний для сервера і кабінету.
 * Кабінет підключає цей самий файл через аліас @shared (див. web/vite.config.ts),
 * тому список мов існує в одному екземплярі.
 * Тут не має бути нічого з Node чи DOM: файл потрапляє в обидві збірки.
 */
export const LANGS = ['uk', 'en', 'de'] as const;

export type Lang = (typeof LANGS)[number];

export const isLang = (v: unknown): v is Lang => LANGS.includes(v as Lang);

/** Назви мовою самої мови — для перемикача */
export const LANG_NAMES: Record<Lang, string> = {
  uk: 'Українська',
  en: 'English',
  de: 'Deutsch',
};

/** Локалі для дат і чисел */
export const LOCALES: Record<Lang, string> = {
  uk: 'uk-UA',
  en: 'en-GB',
  de: 'de-DE',
};

export const DEFAULT_LANG: Lang = 'uk';
