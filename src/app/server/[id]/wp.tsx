import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef } from 'react';
import { ActivityIndicator, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  installWpCli,
  uninstallWpCli,
  parseWpList,
  siteHost,
  WP_BLUE,
  WP_ICON,
  WP_LIST_COMMAND,
  type WpSite,
} from '@/lib/wp';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import { onWpSitesChanged } from '@/lib/wp-events';

/** WordPress sites found on the server. */
export default function WordPressScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, WP_LIST_COMMAND, (r) => parseWpList(r.stdout), { root: true });
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [installing, setInstalling] = useBusyState(false, 'installing');

  const seen = useRef(false);
  const { refresh } = q;
  useFocusEffect(
    useCallback(() => {
      if (seen.current) refresh();
      seen.current = true;
    }, [refresh]),
  );
  // A site created or removed on another screen: reload right away, even before the
  // list is back in front.
  useEffect(() => onWpSitesChanged((sid) => sid === id && refresh()), [id, refresh]);

  const install = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Установить WP-CLI?', 'Install WP-CLI?'),
        tr(
          'Официальный wp-cli.phar (с проверкой контрольной суммы) в /usr/local/bin/wp. Если PHP нет, поставится php-cli.',
          'The official wp-cli.phar (checksum verified) into /usr/local/bin/wp. If PHP is missing, php-cli is installed.',
        ),
        tr('Установить', 'Install'),
        false,
      ))
    )
      return;
    setInstalling(true);
    setJob(null);
    try {
      await installWpCli(s, setJob);
      q.refresh();
    } catch (e) {
      notify(
        tr('WP-CLI не установлен', 'WP-CLI not installed'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setInstalling(false);
    }
  };

  const removeCli = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Удалить WP-CLI?', 'Remove WP-CLI?'),
        tr(
          'Удалится /usr/local/bin/wp и его кеш. Сайты и PHP останутся, но управлять сайтами отсюда будет нельзя, пока WP-CLI не поставите снова.',
          'Removes /usr/local/bin/wp and its cache. Sites and PHP stay, but you cannot manage the sites here until WP-CLI is installed again.',
        ),
        tr('Удалить', 'Remove'),
      ))
    )
      return;
    setInstalling(true);
    try {
      await uninstallWpCli(s);
      q.refresh();
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const ov = q.data;
  const subtitle = (s: WpSite) => {
    const upd = s.pluginUpdates + s.themeUpdates;
    return [
      s.version ? `WordPress ${s.version}` : '',
      s.coreUpdate ? tr(`ядро → ${s.coreUpdate}`, `core → ${s.coreUpdate}`) : '',
      upd ? tr(`обновлений: ${upd}`, `updates: ${upd}`) : '',
      s.url ? s.path : '',
    ]
      .filter(Boolean)
      .join(' · ');
  };

  return (
    <Screen refreshing={q.loading && !!ov} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: 'WordPress' }} />
      {q.loading && !ov && <ScreenSkeleton card={100} sections={[4]} />}
      <ErrorText error={q.error} />
      {ov && (
        <>
          <ListSection
            header={
              ov.sites.length
                ? tr(`Сайты: ${ov.sites.length}`, `Sites: ${ov.sites.length}`)
                : tr('Сайты', 'Sites')
            }
            footer={
              ov.sites.length === 0
                ? tr(
                    'Ищем в /var/www, /srv, /home, /opt и в папках сайтов nginx и Apache.',
                    'We look in /var/www, /srv, /home, /opt and the nginx and Apache site folders.',
                  )
                : !ov.wpcli
                  ? tr(
                      'Без WP-CLI видны только версии. Установите его, чтобы обновлять, проверять и обслуживать сайты.',
                      'Without WP-CLI only versions are shown. Install it to update, check and maintain sites.',
                    )
                  : undefined
            }>
            {ov.sites.length === 0 && (
              <ListRow
                key="none"
                icon={WP_ICON}
                iconColor="#8E8E93"
                title={tr('Сайтов WordPress не найдено', 'No WordPress sites found')}
                subtitle={tr('Создайте новый сайт ниже', 'Create a new site below')}
              />
            )}
            {ov.sites.map((s) => (
              <ListRow
                key={s.path}
                icon={WP_ICON}
                iconColor={s.coreUpdate || s.pluginUpdates + s.themeUpdates ? '#FF9500' : WP_BLUE}
                title={s.title || siteHost(s)}
                subtitle={subtitle(s)}
                chevron
                onPress={() =>
                  router.push({ pathname: '/server/[id]/wp-site', params: { id, path: s.path } })
                }
              />
            ))}
          </ListSection>

          <ListSection>
            <ListRow
              icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
              iconColor="#34C759"
              title={tr('Новый сайт WordPress', 'New WordPress site')}
              subtitle={tr(
                'База, WordPress, веб-сервер и сертификат',
                'Database, WordPress, web server and certificate',
              )}
              chevron
              onPress={() => router.push({ pathname: '/server/[id]/wp-new', params: { id } })}
            />
            {ov.wpcli ? (
              <ListRow
                icon={{ ios: 'terminal.fill', android: 'terminal', web: 'terminal' }}
                iconColor="#8E8E93"
                title="WP-CLI"
                subtitle={`${ov.wpcli}${ov.php ? ` · PHP ${ov.php}` : ''}`}
                onPress={installing ? undefined : removeCli}
                right={
                  installing ? (
                    <ActivityIndicator />
                  ) : (
                    <ThemedText type="small" style={{ color: '#FF3B30' }}>
                      {tr('удалить', 'remove')}
                    </ThemedText>
                  )
                }
              />
            ) : (
              <ListRow
                icon={{ ios: 'arrow.down.circle.fill', android: 'download', web: 'download' }}
                iconColor={WP_BLUE}
                title={tr('Установить WP-CLI', 'Install WP-CLI')}
                subtitle={
                  ov.php ? `PHP ${ov.php}` : tr('PHP тоже поставится', 'PHP will be installed too')
                }
                onPress={installing ? undefined : install}
                right={installing ? <ActivityIndicator /> : undefined}
              />
            )}
          </ListSection>
        </>
      )}
      {(job || installing) && <JobLog title="WP-CLI" job={job} running={installing} />}
      {ov && ov.sites.length > 0 && (
        <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
          {tr(
            'WP-CLI работает от владельца файлов сайта и без загрузки плагинов — сломанный плагин ему не помешает.',
            "WP-CLI runs as the site files' owner without loading plugins, so a broken plugin doesn't get in the way.",
          )}
        </ThemedText>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  note: { textAlign: 'center', marginTop: Spacing.three },
});
