import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { useCallback, useRef } from 'react';
import { ActivityIndicator, Linking, StyleSheet } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import {
  agentAtLeast,
  base64Encode,
  runAgent,
  runShell,
  useAgentQuery,
  type AgentVersion,
} from '@/lib/agent';
import { setWpRule, WP_MIN_AGENT, wpRule, type AlertRule } from '@/lib/alerts';
import { getServer } from '@/lib/servers';
import {
  caddyHttpsOn,
  CADDY_SITES_COMMAND,
  parseCaddySites,
  parseWebDetect,
  WEB_DETECT,
} from '@/lib/docker-extras';
import { useShellQuery } from '@/lib/shell-query';
import {
  detailsCommand,
  enableWpHttps,
  pointsHere,
  setWpUrl,
  installWpCli,
  monitorSite,
  NoWpCliError,
  parseDetails,
  parseRemovalInfo,
  removalInfoCommand,
  removeSite,
  updateSite,
  WP_BLUE,
} from '@/lib/wp';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import { wpSitesChanged } from '@/lib/wp-events';

type Nav = 'wp-ext' | 'wp-security' | 'wp-users' | 'wp-tools' | 'wp-backups';

/** One WordPress site: versions, updates (with a backup and rollback), the way to the rest. */
export default function WpSiteScreen() {
  const { id, path } = useLocalSearchParams<{ id: string; path: string }>();
  const q = useShellQuery(id, path ? detailsCommand(path) : null, (r) => parseDetails(r.stdout), {
    root: true,
  });
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const wpAlertsOk = agentAtLeast(version.data?.version, WP_MIN_AGENT);
  const rulesQ = useAgentQuery<{ rules: AlertRule[] }>(
    wpAlertsOk ? id : undefined,
    ['alerts', 'get'],
    {
      root: true,
    },
  );
  const alertOn = !!(rulesQ.data && path && wpRule(rulesQ.data.rules, path)?.enabled);

  const seen = useRef(false);
  const { refresh } = q;
  useFocusEffect(
    useCallback(() => {
      if (seen.current) refresh();
      seen.current = true;
    }, [refresh]),
  );

  const d = q.data;
  const plugUpd = d?.plugins.filter((p) => p.update) ?? [];
  const themeUpd = d?.themes.filter((p) => p.update) ?? [];
  const core = d?.coreUpdates[0];
  const total = plugUpd.length + themeUpd.length + (core ? 1 : 0);

  const run = async (
    key: string,
    title: string,
    fn: (p: (j: JobProgress) => void) => Promise<unknown>,
  ) => {
    setBusy(key);
    setJob(null);
    try {
      await fn(setJob);
      notify(title, tr('Готово', 'Done'));
      q.refresh();
    } catch (e) {
      notify(title, e instanceof Error ? e.message : String(e));
      q.refresh();
    } finally {
      setBusy(null);
    }
  };

  const updateAll = async (onlyCore = false) => {
    const s = getServer(id);
    if (!s || !d) return;
    const what = onlyCore
      ? tr(`ядро до ${core?.version}`, `core to ${core?.version}`)
      : [
          core ? tr(`ядро до ${core.version}`, `core to ${core.version}`) : '',
          plugUpd.length ? tr(`плагины: ${plugUpd.length}`, `plugins: ${plugUpd.length}`) : '',
          themeUpd.length ? tr(`темы: ${themeUpd.length}`, `themes: ${themeUpd.length}`) : '',
        ]
          .filter(Boolean)
          .join(', ');
    if (
      !(await confirmAction(
        tr('Обновить?', 'Update?'),
        tr(
          `Будет обновлено: ${what}. Сначала бэкап базы и файлов (без uploads); если после обновления сайт отвечает ошибкой 5xx, всё вернётся как было.`,
          `To update: ${what}. A database and files backup (without uploads) comes first; if the site answers 5xx afterwards, everything is rolled back.`,
        ),
        tr('Обновить', 'Update'),
        false,
      ))
    )
      return;
    await run('update', tr('Обновление WordPress', 'WordPress update'), (p) =>
      updateSite(
        s,
        path,
        onlyCore
          ? { core: true, plugins: [], themes: [] }
          : {
              core: !!core,
              plugins: plugUpd.map((x) => x.name),
              themes: themeUpd.map((x) => x.name),
            },
        p,
      ),
    );
  };

  const monitor = async () => {
    const s = getServer(id);
    if (!s || !d) return;
    try {
      const added = await monitorSite(s, d.home || d.url);
      notify(
        tr('Мониторинг', 'Monitoring'),
        added
          ? tr(
              'Агент будет проверять сайт раз в минуту. Включите алерт «Сайт не отвечает» на экране алертов.',
              'The agent checks the site every minute. Turn on the "Site down" alert on the alerts screen.',
            )
          : tr('Этот сайт уже проверяется.', 'This site is already checked.'),
      );
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    }
  };

  const toggleAlert = async () => {
    const s = getServer(id);
    if (!s || !rulesQ.data || !d) return;
    setBusy('alert');
    try {
      const host = (d.home || d.url).replace(/^https?:\/\//, '').replace(/\/$/, '');
      const rules = setWpRule(rulesQ.data.rules, path, host, !alertOn);
      await runAgent(s, ['alerts', 'set', base64Encode(JSON.stringify({ rules }))], { root: true });
      rulesQ.refresh();
    } catch (e) {
      notify(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const remove = async () => {
    const s = getServer(id);
    if (!s || !d) return;
    let info;
    try {
      info = parseRemovalInfo((await runShell(s, removalInfoCommand(path), { root: true })).stdout);
    } catch (e) {
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      return;
    }
    const host = (d.home || d.url).replace(/^https?:\/\//, '').replace(/\/$/, '');
    const localDb = !info.dbHost || /^(localhost|127\.0\.0\.1)(:\d+)?$/.test(info.dbHost);
    const go = async (dropDb: boolean, backup: boolean) => {
      if (
        !(await confirmAction(
          tr(`Удалить ${host}?`, `Remove ${host}?`),
          [
            tr(`Папка ${path} удалится целиком.`, `The folder ${path} is deleted entirely.`),
            dropDb
              ? tr(
                  `База ${info.dbName} и её пользователь удалятся.`,
                  `Database ${info.dbName} and its user are dropped.`,
                )
              : tr(`База ${info.dbName} останется.`, `Database ${info.dbName} stays.`),
            info.vhosts.length
              ? tr(
                  `Настройки веб-сервера: ${info.vhosts.join(', ')}.`,
                  `Web server config: ${info.vhosts.join(', ')}.`,
                )
              : '',
            backup
              ? tr(
                  'Перед этим — последний бэкап в /var/backups/wordpress.',
                  'A final backup goes to /var/backups/wordpress first.',
                )
              : tr('Без бэкапа — вернуть будет нельзя.', 'No backup: this cannot be undone.'),
          ]
            .filter(Boolean)
            .join(' '),
          tr('Удалить сайт', 'Remove site'),
        ))
      )
        return;
      setBusy('remove');
      setJob(null);
      try {
        await removeSite(s, path, { info, dropDb, backup }, setJob);
        wpSitesChanged(id);
        const rules = rulesQ.data?.rules;
        if (rules && wpRule(rules, path)) {
          const next = rules.filter((r) => !(r.metric === 'wp_updates' && r.target === path));
          await runAgent(s, ['alerts', 'set', base64Encode(JSON.stringify({ rules: next }))], {
            root: true,
          }).catch(() => undefined);
        }
        notify(tr('Сайт удалён', 'Site removed'), host);
        router.back();
      } catch (e) {
        notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      } finally {
        setBusy(null);
      }
    };
    showSheet(
      tr(`Удалить сайт ${host}?`, `Remove site ${host}?`),
      localDb
        ? tr(`База: ${info.dbName || '?'}`, `Database: ${info.dbName || '?'}`)
        : tr(
            `База на ${info.dbHost} — её не трогаю.`,
            `The database is on ${info.dbHost} — not touching it.`,
          ),
      [
        ...(localDb && info.dbName
          ? [
              {
                text: tr(
                  'Удалить сайт и базу (с последним бэкапом)',
                  'Remove site and database (with a final backup)',
                ),
                destructive: true,
                run: () => go(true, true),
              },
            ]
          : []),
        {
          text: tr(
            'Удалить файлы, базу оставить (с бэкапом)',
            'Remove files, keep the database (with a backup)',
          ),
          run: () => go(false, true),
        },
        ...(localDb && info.dbName
          ? [
              {
                text: tr('Удалить всё без бэкапа', 'Remove everything without a backup'),
                destructive: true,
                run: () => go(true, false),
              },
            ]
          : []),
      ],
    );
  };

  const nav = (pathname: Nav, extra: Record<string, string> = {}) =>
    router.push({ pathname: `/server/[id]/${pathname}`, params: { id, path, ...extra } });

  const host = (d?.home || d?.url || '').replace(/^https?:\/\//, '').replace(/\/$/, '');

  /** Certificate (certbot for nginx/Apache, Caddy itself) and home/siteurl → https. */
  const turnOnHttps = async () => {
    const s = getServer(id);
    if (!s || !path || !host || host.includes('/')) return;
    const ok = await confirmAction(
      tr('Включить HTTPS?', 'Turn on HTTPS?'),
      tr(
        `Домен ${host} должен уже указывать на этот сервер. Если сертификат не выпустится, сайт продолжит работать по http — ничего не сломается.`,
        `${host} must already point to this server. If the certificate isn’t issued, the site keeps working over http — nothing breaks.`,
      ),
      tr('Включить', 'Turn on'),
      false,
    );
    if (!ok) return;
    setBusy('https');
    try {
      const det = parseWebDetect((await runShell(s, WEB_DETECT, { root: true })).stdout);
      if (det.running === 'caddy') {
        if ((await pointsHere(s, host)) === false)
          throw new Error(
            tr(
              `${host} ещё не указывает на этот сервер — проверьте A-запись.`,
              `${host} doesn’t point to this server yet — check the A record.`,
            ),
          );
        const sites = parseCaddySites(
          (await runShell(s, CADDY_SITES_COMMAND, { root: true })).stdout,
        );
        const site = sites[host];
        if (site && !site.https) await caddyHttpsOn(s, host, site.file);
        await setWpUrl(s, path, `https://${host}`);
      } else if (det.running === 'nginx' || det.running === 'apache') {
        await enableWpHttps(s, path, host, det.running);
      } else
        throw new Error(
          tr(
            'Не понял, какой веб-сервер обслуживает сайт. Выпустите сертификат в разделе «SSL-сертификаты».',
            'Can’t tell which web server serves the site. Issue a certificate in the SSL section.',
          ),
        );
      notify(tr('HTTPS включён', 'HTTPS is on'), `https://${host}`);
      q.refresh();
    } catch (e) {
      notify(
        tr('HTTPS не включился', 'HTTPS was not turned on'),
        `${e instanceof Error ? e.message : String(e)}\n\n${tr('Сайт по-прежнему работает по http.', 'The site still works over http.')}`,
      );
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen refreshing={q.loading && !!d} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: host || 'WordPress' }} />
      {q.loading && !d && (
        <>
          <ThemedText type="small" themeColor="textSecondary" style={styles.center}>
            {tr('Проверяем обновления…', 'Checking for updates…')}
          </ThemedText>
          <ScreenSkeleton card={110} sections={[4, 3]} />
        </>
      )}
      {q.error instanceof NoWpCliError ? (
        <ListSection header={tr('Нужен WP-CLI', 'WP-CLI needed')}>
          <ListRow
            icon={{ ios: 'arrow.down.circle.fill', android: 'download', web: 'download' }}
            iconColor={WP_BLUE}
            title={tr('Установить WP-CLI', 'Install WP-CLI')}
            onPress={
              busy
                ? undefined
                : () => {
                    const s = getServer(id);
                    if (s) void run('wpcli', 'WP-CLI', (p) => installWpCli(s, p));
                  }
            }
            right={busy === 'wpcli' ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      ) : (
        <ErrorText error={q.error} />
      )}

      {d && (
        <>
          <ListSection>
            <InfoRow label={tr('Адрес', 'Address')} value={d.home || d.url} />
            <InfoRow label="WordPress" value={d.version} />
            <InfoRow label="PHP" value={d.php} />
            <InfoRow label={tr('Папка', 'Folder')} value={path} mono />
            <InfoRow label={tr('Владелец файлов', 'Files owner')} value={d.owner} />
            {d.dbSize ? <InfoRow label={tr('База', 'Database')} value={d.dbSize} /> : null}
            {/^http:\/\//.test(d.home || d.url) && (
              <ListRow
                icon={{ ios: 'lock.open.fill', android: 'lock_open', web: 'lock_open' }}
                iconColor="#FF9500"
                title={tr('Включить HTTPS', 'Turn on HTTPS')}
                subtitle={tr(
                  'Сайт открывается по http. Сертификат Let’s Encrypt и перевод адреса WordPress на https',
                  'The site opens over http. A Let’s Encrypt certificate and switching WordPress to https',
                )}
                right={busy === 'https' ? <ActivityIndicator /> : undefined}
                onPress={busy ? undefined : turnOnHttps}
              />
            )}
            {d.maintenance ? (
              <InfoRow
                label={tr('Режим обслуживания', 'Maintenance mode')}
                value={tr('включён', 'on')}
              />
            ) : null}
          </ListSection>

          <ListSection
            header={tr('Обновления', 'Updates')}
            footer={
              core?.type === 'minor'
                ? tr(
                    'Минорные выпуски ядра (x.y.Z) — это исправления безопасности, их стоит ставить сразу.',
                    'Minor core releases (x.y.Z) are security fixes; install them right away.',
                  )
                : undefined
            }>
            {core && (
              <ListRow
                icon={{ ios: 'shield.lefthalf.filled', android: 'security', web: 'security' }}
                iconColor={core.type === 'minor' ? '#FF3B30' : '#FF9500'}
                title={tr(
                  `Ядро ${d.version} → ${core.version}`,
                  `Core ${d.version} → ${core.version}`,
                )}
                subtitle={
                  core.type === 'minor'
                    ? tr('исправления безопасности', 'security fixes')
                    : tr('новая версия', 'new version')
                }
                onPress={busy ? undefined : () => updateAll(true)}
              />
            )}
            {plugUpd.map((p) => (
              <ListRow
                key={`p${p.name}`}
                icon={{ ios: 'puzzlepiece.extension.fill', android: 'extension', web: 'extension' }}
                iconColor="#FF9500"
                title={p.title}
                subtitle={`${p.version} → ${p.updateVersion}`}
              />
            ))}
            {themeUpd.map((p) => (
              <ListRow
                key={`t${p.name}`}
                icon={{ ios: 'paintbrush.fill', android: 'palette', web: 'palette' }}
                iconColor="#FF9500"
                title={p.title}
                subtitle={`${p.version} → ${p.updateVersion}`}
              />
            ))}
            {total === 0 && (
              <ListRow
                icon={{
                  ios: 'checkmark.circle.fill',
                  android: 'check_circle',
                  web: 'check_circle',
                }}
                iconColor="#34C759"
                title={tr('Всё обновлено', 'Everything is up to date')}
              />
            )}
          </ListSection>
          {total > 0 && (
            <Button
              title={tr(`Обновить всё (${total})`, `Update everything (${total})`)}
              loading={busy === 'update'}
              disabled={!!busy}
              onPress={() => updateAll()}
            />
          )}
          {(job || busy === 'update' || busy === 'wpcli') && (
            <JobLog title={tr('Выполнение', 'Progress')} job={job} running={!!busy} />
          )}

          <ListSection header={tr('Сайт', 'Site')}>
            <ListRow
              icon={{ ios: 'puzzlepiece.extension.fill', android: 'extension', web: 'extension' }}
              iconColor="#5856D6"
              title={tr('Плагины', 'Plugins')}
              subtitle={tr(
                `${d.plugins.length}, активны ${d.plugins.filter((p) => p.status === 'active').length}`,
                `${d.plugins.length}, ${d.plugins.filter((p) => p.status === 'active').length} active`,
              )}
              chevron
              onPress={() => nav('wp-ext', { kind: 'plugin' })}
            />
            <ListRow
              icon={{ ios: 'paintbrush.fill', android: 'palette', web: 'palette' }}
              iconColor="#AF52DE"
              title={tr('Темы', 'Themes')}
              subtitle={
                d.themes.find((t) => t.status === 'active')?.title ?? String(d.themes.length)
              }
              chevron
              onPress={() => nav('wp-ext', { kind: 'theme' })}
            />
            <ListRow
              icon={{
                ios: 'checkmark.shield.fill',
                android: 'verified_user',
                web: 'verified_user',
              }}
              iconColor="#34C759"
              title={tr('Проверка безопасности', 'Security check')}
              subtitle={tr(
                'Контрольные суммы, уязвимости, права',
                'Checksums, vulnerabilities, permissions',
              )}
              chevron
              onPress={() => nav('wp-security', { host })}
            />
            <ListRow
              icon={{ ios: 'person.2.fill', android: 'group', web: 'group' }}
              iconColor="#0A84FF"
              title={tr('Пользователи', 'Users')}
              subtitle={tr(
                `${d.users.length}, админов ${d.users.filter((u) => u.roles.includes('administrator')).length}`,
                `${d.users.length}, ${d.users.filter((u) => u.roles.includes('administrator')).length} admins`,
              )}
              chevron
              onPress={() => nav('wp-users')}
            />
            <ListRow
              icon={{ ios: 'wrench.and.screwdriver.fill', android: 'build', web: 'build' }}
              iconColor="#8E8E93"
              title={tr('Обслуживание', 'Maintenance')}
              subtitle={tr(
                'Кеш, режим обслуживания, cron, замена домена',
                'Cache, maintenance mode, cron, domain replace',
              )}
              chevron
              onPress={() => nav('wp-tools', { maint: d.maintenance ? '1' : '' })}
            />
            <ListRow
              icon={{ ios: 'externaldrive.fill', android: 'backup', web: 'backup' }}
              iconColor="#FF9500"
              title={tr('Бэкапы', 'Backups')}
              subtitle={tr('База и wp-content', 'Database and wp-content')}
              chevron
              onPress={() => nav('wp-backups')}
            />
          </ListSection>

          <ListSection
            header={tr('Наблюдение', 'Watching')}
            footer={
              d.debug
                ? tr(
                    'Включён WP_DEBUG — на рабочем сайте его лучше выключить (Обслуживание).',
                    'WP_DEBUG is on: better turn it off on a live site (Maintenance).',
                  )
                : undefined
            }>
            <ListRow
              icon={{ ios: 'waveform.path.ecg', android: 'monitor_heart', web: 'monitor_heart' }}
              iconColor="#FF3B30"
              title={tr('Следить за доступностью', 'Watch availability')}
              subtitle={tr(
                'Агент проверяет сайт раз в минуту',
                'The agent checks the site every minute',
              )}
              onPress={monitor}
            />
            {wpAlertsOk ? (
              <ListRow
                icon={{
                  ios: 'bell.badge.fill',
                  android: 'notifications_active',
                  web: 'notifications_active',
                }}
                iconColor={alertOn ? '#FF9500' : '#8E8E93'}
                title={tr(
                  'Уведомлять об обновлениях безопасности',
                  'Notify about security updates',
                )}
                subtitle={
                  alertOn
                    ? tr(
                        'включено · проверка раз в 6 часов: ядро и плагины с уязвимостями',
                        'on · checked every 6 hours: core and vulnerable plugins',
                      )
                    : tr('выключено', 'off')
                }
                onPress={busy || !rulesQ.data ? undefined : toggleAlert}
                right={busy === 'alert' ? <ActivityIndicator /> : undefined}
              />
            ) : version.data ? (
              <ListRow
                icon={{ ios: 'bell.slash', android: 'notifications_off', web: 'notifications_off' }}
                iconColor="#8E8E93"
                title={tr(
                  'Уведомления об обновлениях безопасности',
                  'Security update notifications',
                )}
                subtitle={tr(`нужен агент ${WP_MIN_AGENT}+`, `needs agent ${WP_MIN_AGENT}+`)}
              />
            ) : null}
            <ListRow
              icon={{ ios: 'safari.fill', android: 'open_in_browser', web: 'open_in_browser' }}
              iconColor={WP_BLUE}
              title={tr('Открыть админку', 'Open the dashboard')}
              subtitle={`${(d.url || d.home).replace(/\/$/, '')}/wp-admin/`}
              onPress={() =>
                void Linking.openURL(`${(d.url || d.home).replace(/\/$/, '')}/wp-admin/`)
              }
            />
          </ListSection>
          <ListSection
            footer={tr(
              'Файлы, база (по выбору), настройки nginx/Apache/Caddy. Бэкапы в /var/backups/wordpress остаются.',
              'Files, the database (optional), the nginx/Apache/Caddy config. Backups in /var/backups/wordpress stay.',
            )}>
            <ListRow
              icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
              iconColor="#FF3B30"
              title={tr('Удалить сайт', 'Remove site')}
              titleColor="#FF3B30"
              onPress={busy ? undefined : remove}
              right={busy === 'remove' ? <ActivityIndicator /> : undefined}
            />
          </ListSection>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  center: { textAlign: 'center', marginTop: Spacing.two },
});
