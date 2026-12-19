import { tr } from './i18n';

const TITLES = {
  notifications: tr('Уведомления', 'Notifications'),
  quiet: tr('Тихие часы', 'Quiet hours'),
  reminders: tr('Напоминания', 'Reminders'),
  digest: tr('Сводка', 'Digest'),
  appearance: tr('Оформление', 'Appearance'),
  language: tr('Язык (Language)', 'Language'),
  refresh: tr('Обновление данных', 'Data refresh'),
  security: tr('Код-пароль и защита', 'Passcode and privacy'),
  phonekey: tr('SSH-ключ телефона', 'Phone SSH key'),
  agent: tr('Агент smagent', 'smagent agent'),
  connections: tr('SSH-соединения', 'SSH connections'),
  sync: tr('Синхронизация iCloud', 'iCloud sync'),
  transfer: tr('Перенос на другой телефон', 'Move to another phone'),
  about: tr('О приложении', 'About'),
};

export type SettingsPage = keyof typeof TITLES;

/** Title of a settings page: the same in the list and in the page's header. */
export const settingsTitle = (p: SettingsPage): string => TITLES[p] ?? tr('Настройки', 'Settings');
