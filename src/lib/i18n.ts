/**
 * Interface language. Every user-visible string is written in place as
 * tr('по-русски', 'in English'), so the two versions live side by side and
 * nothing depends on a key catalogue.
 *
 * The language is fixed for the whole run of the JS bundle: it is read
 * synchronously when this module loads (before any screen's constants), and
 * switching it reloads the app.
 */
import { reloadAppAsync } from 'expo';
import Storage from 'expo-sqlite/kv-store';

export type Lang = 'ru' | 'en';
export type LangSetting = 'auto' | Lang;

const KEY = 'ui.language.v1';

function deviceLang(): Lang {
  try {
    const loc = Intl.DateTimeFormat().resolvedOptions().locale ?? '';
    // Russian and the languages whose speakers usually read Russian UI.
    return /^(ru|uk|be|kk|ky|uz|tg|hy|az|ka)\b/i.test(loc) ? 'ru' : 'en';
  } catch {
    return 'ru';
  }
}

function readSetting(): LangSetting {
  try {
    const v = Storage.getItemSync(KEY);
    return v === 'ru' || v === 'en' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

const setting = readSetting();
/** The language of this run. */
export const lang: Lang = setting === 'auto' ? deviceLang() : setting;
export const isEn = lang === 'en';

/** Picks the string for the current language. */
export function tr(ru: string, en: string): string {
  return isEn ? en : ru;
}

/** Locale for toLocaleString / Intl. */
export const locale = isEn ? 'en-US' : 'ru-RU';

/** Word form for a count: Russian has three, English two. */
export function pl(n: number, one: string, few: string, many: string, enOne: string, enMany: string) {
  if (isEn) return Math.abs(n) === 1 ? enOne : enMany;
  const m10 = Math.abs(n) % 10;
  const m100 = Math.abs(n) % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

export function getLanguageSetting(): LangSetting {
  return setting;
}

/** Saves the choice and restarts the JS bundle so every screen picks it up. */
export async function setLanguage(next: LangSetting) {
  Storage.setItemSync(KEY, next);
  try {
    await reloadAppAsync('language changed');
  } catch {
    // Dev client without expo-updates: the new language applies on next launch.
  }
}
