import { Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  configTooOpen,
  detailsCommand,
  fetchVulns,
  maintenance,
  MAINT_TITLES,
  parseDetails,
  parseSecurity,
  securityCommand,
  type MaintenanceAction,
} from '@/lib/wp';
import { useBusyState } from '@/lib/refresh-tracker';

const OK = { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' } as const;
const BAD = { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' } as const;
const GREEN = '#34C759';
const RED = '#FF3B30';
const ORANGE = '#FF9500';

/** Checksums, known vulnerabilities, debug on production, permissions, weak admin logins. */
export default function WpSecurityScreen() {
  const { id, path, host } = useLocalSearchParams<{ id: string; path: string; host?: string }>();
  const q = useShellQuery(
    id,
    path ? securityCommand(path) : null,
    (r) => parseSecurity(r.stdout, host ?? ''),
    {
      root: true,
    },
  );
  const det = useShellQuery(id, path ? detailsCommand(path) : null, (r) => parseDetails(r.stdout), {
    root: true,
  });
  const [vulns, setVulns] = useState<{ name: string; title: string; fixedIn: string }[] | null>(
    null,
  );
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');

  const key = det.data
    ? [
        ...det.data.plugins.map((p) => `plugin:${p.name}:${p.version}`),
        ...det.data.themes.map((t) => `theme:${t.name}:${t.version}`),
      ].join(',')
    : '';
  useEffect(() => {
    if (!key) return;
    let cancelled = false;
    void (async () => {
      const out: { name: string; title: string; fixedIn: string }[] = [];
      for (const item of key.split(',')) {
        const [kind, name, version] = item.split(':') as ['plugin' | 'theme', string, string];
        try {
          for (const v of await fetchVulns(kind, name, version))
            out.push({ name, title: v.title, fixedIn: v.fixedIn });
        } catch {
          // offline: skip
        }
      }
      if (!cancelled) setVulns(out);
    })();
    return () => {
      cancelled = true;
    };
  }, [key]);

  const fix = async (a: MaintenanceAction) => {
    const s = getServer(id);
    if (!s) return;
    if (!(await confirmAction(MAINT_TITLES[a]() + '?', path, tr('Сделать', 'Do it'), false)))
      return;
    setBusy(a);
    try {
      await maintenance(s, path, a);
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const r = q.data;
  const core = det.data?.coreUpdates[0];

  return (
    <Screen refreshing={q.loading && !!r} onRefresh={() => (q.refresh(), det.refresh())}>
      <Stack.Screen options={{ title: tr('Безопасность', 'Security') }} />
      {q.loading && !r && <ScreenSkeleton card={100} sections={[5]} />}
      <ErrorText error={q.error} />
      {r && (
        <>
          <ListSection header={tr('Целостность файлов', 'File integrity')}>
            <ListRow
              icon={r.coreChecksums.ok ? OK : BAD}
              iconColor={r.coreChecksums.ok ? GREEN : RED}
              title={
                r.coreChecksums.ok
                  ? tr('Файлы ядра не изменены', 'Core files are unchanged')
                  : tr('Файлы ядра отличаются от оригинала', 'Core files differ from the original')
              }
              subtitle={
                r.coreChecksums.ok
                  ? undefined
                  : r.coreChecksums.text.split('\n').slice(0, 6).join('\n')
              }
            />
            <ListRow
              icon={r.pluginChecksums.length ? BAD : OK}
              iconColor={r.pluginChecksums.length ? RED : GREEN}
              title={
                r.pluginChecksums.length
                  ? tr(
                      `Изменённые файлы плагинов: ${r.pluginChecksums.length}`,
                      `Changed plugin files: ${r.pluginChecksums.length}`,
                    )
                  : tr(
                      'Плагины с wordpress.org не изменены',
                      'Plugins from wordpress.org are unchanged',
                    )
              }
              subtitle={
                r.pluginChecksums
                  .slice(0, 6)
                  .map((p) => `${p.plugin}: ${p.file}`)
                  .join('\n') || undefined
              }
            />
            <ListRow
              icon={r.phpInUploads.length ? BAD : OK}
              iconColor={r.phpInUploads.length ? RED : GREEN}
              title={
                r.phpInUploads.length
                  ? tr('PHP-файлы в uploads', 'PHP files in uploads')
                  : tr('В uploads нет PHP-файлов', 'No PHP files in uploads')
              }
              subtitle={
                r.phpInUploads.length
                  ? `${r.phpInUploads.join('\n')}\n${tr('Так часто выглядит взлом.', 'This often means a break-in.')}`
                  : undefined
              }
            />
          </ListSection>

          <ListSection header={tr('Уязвимости', 'Vulnerabilities')}>
            {core && (
              <ListRow
                icon={BAD}
                iconColor={core.type === 'minor' ? RED : ORANGE}
                title={tr(`Ядро: есть ${core.version}`, `Core: ${core.version} available`)}
                subtitle={
                  core.type === 'minor'
                    ? tr('выпуск с исправлениями безопасности', 'a security release')
                    : undefined
                }
              />
            )}
            {vulns === null ? (
              <ListRow
                icon={{ ios: 'hourglass', android: 'hourglass_empty', web: 'hourglass_empty' }}
                iconColor="#8E8E93"
                title={tr('Сверяем плагины и темы…', 'Checking plugins and themes…')}
                right={<ActivityIndicator />}
              />
            ) : vulns.length === 0 ? (
              <ListRow
                icon={OK}
                iconColor={GREEN}
                title={tr('Известных уязвимостей нет', 'No known vulnerabilities')}
              />
            ) : (
              vulns
                .slice(0, 20)
                .map((v, i) => (
                  <ListRow
                    key={i}
                    icon={BAD}
                    iconColor={RED}
                    title={v.name}
                    subtitle={`${v.title}${v.fixedIn ? tr(` · исправлено в ${v.fixedIn}`, ` · fixed in ${v.fixedIn}`) : tr(' · исправления нет', ' · no fix')}`}
                  />
                ))
            )}
          </ListSection>

          <ListSection header={tr('Настройки', 'Settings')}>
            <ListRow
              icon={r.debug ? BAD : OK}
              iconColor={r.debug ? ORANGE : GREEN}
              title={
                r.debug
                  ? tr('WP_DEBUG включён', 'WP_DEBUG is on')
                  : tr('WP_DEBUG выключен', 'WP_DEBUG is off')
              }
              subtitle={
                r.debug && r.debugDisplay
                  ? tr('Ошибки видны посетителям', 'Errors are shown to visitors')
                  : undefined
              }
              onPress={r.debug && !busy ? () => fix('debug-off') : undefined}
              right={busy === 'debug-off' ? <ActivityIndicator /> : r.debug ? <Fix /> : undefined}
            />
            <ListRow
              icon={r.fileEdit ? BAD : OK}
              iconColor={r.fileEdit ? ORANGE : GREEN}
              title={
                r.fileEdit
                  ? tr('Редактор файлов в админке включён', 'Dashboard file editor is on')
                  : tr('Редактор файлов выключен', 'File editor is off')
              }
              subtitle={
                r.fileEdit
                  ? tr(
                      'Взломанный админ сможет менять PHP-код',
                      'A hijacked admin can change PHP code',
                    )
                  : undefined
              }
              onPress={r.fileEdit && !busy ? () => fix('no-file-edit') : undefined}
              right={
                busy === 'no-file-edit' ? <ActivityIndicator /> : r.fileEdit ? <Fix /> : undefined
              }
            />
            <ListRow
              icon={configTooOpen(r.configMode) ? BAD : OK}
              iconColor={configTooOpen(r.configMode) ? ORANGE : GREEN}
              title={tr(
                `Права wp-config.php: ${r.configMode || '?'}`,
                `wp-config.php mode: ${r.configMode || '?'}`,
              )}
              subtitle={
                configTooOpen(r.configMode)
                  ? tr(
                      'Пароль базы может прочитать любой пользователь сервера',
                      'Any server user can read the database password',
                    )
                  : undefined
              }
              onPress={configTooOpen(r.configMode) && !busy ? () => fix('config-perms') : undefined}
              right={
                busy === 'config-perms' ? (
                  <ActivityIndicator />
                ) : configTooOpen(r.configMode) ? (
                  <Fix />
                ) : undefined
              }
            />
            <ListRow
              icon={r.worldWritable.length ? BAD : OK}
              iconColor={r.worldWritable.length ? ORANGE : GREEN}
              title={
                r.worldWritable.length
                  ? tr(
                      'Есть файлы, доступные на запись всем',
                      'Some files are writable by everyone',
                    )
                  : tr('Нет файлов с записью для всех', 'No world-writable files')
              }
              subtitle={r.worldWritable.slice(0, 5).join('\n') || undefined}
            />
            <ListRow
              icon={r.weakAdmins.length ? BAD : OK}
              iconColor={r.weakAdmins.length ? ORANGE : GREEN}
              title={
                r.weakAdmins.length
                  ? tr('Администраторы с простыми логинами', 'Admins with guessable logins')
                  : tr('Логины админов не очевидные', 'Admin logins are not obvious')
              }
              subtitle={
                r.weakAdmins.length
                  ? `${r.weakAdmins.join(', ')} — ${tr('их подбирают первыми', 'bots try these first')}`
                  : undefined
              }
            />
          </ListSection>
          <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
            {tr(
              'Нажмите на пункт с кнопкой «исправить», чтобы поправить его.',
              'Tap an item marked "fix" to fix it.',
            )}
          </ThemedText>
        </>
      )}
    </Screen>
  );
}

function Fix() {
  return (
    <ThemedText type="small" style={{ color: '#0A84FF' }}>
      {tr('исправить', 'fix')}
    </ThemedText>
  );
}

const styles = StyleSheet.create({
  note: { textAlign: 'center', marginTop: Spacing.two },
});
