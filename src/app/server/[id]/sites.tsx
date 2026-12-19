import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { FoldIcon, ListRow, ListSection } from '@/components/grouped-list';
import type { RowAction } from '@/components/row-actions';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { SiteForm } from '@/components/site-form';
import { SiteRow } from '@/components/site-row';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import {
  agentAtLeast,
  base64Encode,
  runAgent,
  useAgentQuery,
  type AgentVersion,
} from '@/lib/agent';
import { setSiteRule, siteRule, type AlertRule } from '@/lib/alerts';
import { pl, tr } from '@/lib/i18n';
import { useNow } from '@/lib/maintenance';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { useBusyState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  DISCOVER_SITES_COMMAND,
  parseFoundSites,
  urlHost,
  type FoundSite,
} from '@/lib/site-discovery';
import { onServerChanged } from '@/lib/site-events';
import {
  MAX_SITES,
  SITES_MIN_AGENT,
  changeSites,
  checkSiteNow,
  isStale,
  latestResult,
  newSiteId,
  type Site,
  type SiteResult,
  type SiteView,
} from '@/lib/sites';

const DELAYS = [
  { value: 0, label: tr('Сразу', 'Instantly') },
  { value: 120, label: tr('2 мин', '2 min') },
  { value: 300, label: tr('5 мин', '5 min') },
  { value: 900, label: tr('15 мин', '15 min') },
];
/** Found sites shown before «show all». */
const FEW = 5;

export default function SitesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const now = useNow(15_000);
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const ok = agentAtLeast(version.data?.version, SITES_MIN_AGENT);
  // A site just added gets its first check within seconds: look for it more often.
  const [waitingFrom, setWaitingFrom] = useState<number | null>(null);
  // No first check in three minutes: the agent isn't checking at all.
  const overdue = waitingFrom != null && now - waitingFrom > 3 * 60_000;
  const q = useAgentQuery<{ sites: SiteView[] }>(ok ? id : undefined, ['sites', 'list'], {
    pollMs: waitingFrom != null && !overdue ? 4_000 : 30_000,
  });
  const rulesQ = useAgentQuery<{ rules: AlertRule[] }>(ok ? id : undefined, ['alerts', 'get']);
  const platform = useServerPlatform(id);
  const found = useShellQuery(
    ok && !isWindows(platform) ? id : undefined,
    DISCOVER_SITES_COMMAND,
    (r) => parseFoundSites(r.stdout),
    { root: true },
  );

  const [form, setForm] = useState<{ site?: SiteView } | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [allFound, setAllFound] = useState(false);
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [checks, setChecks] = useState<Record<string, SiteResult>>({});

  const refreshFound = found.refresh;
  // A site was set up on the web server screen: it can be watched now.
  useEffect(
    () => onServerChanged('sites', (sid) => sid === id && refreshFound()),
    [id, refreshFound],
  );

  const rows = (q.data?.sites ?? []).map((site) => ({
    site,
    r: latestResult(site, checks[site.id]),
  }));
  const rank = (r?: SiteResult) => (!r ? 1 : r.ok ? 2 : 0);
  rows.sort((a, b) => rank(a.r) - rank(b.r) || a.site.name.localeCompare(b.site.name));
  const sites = rows.map((x) => x.site);
  const unchecked = sites.filter((s) => !s.result).length;
  const isWaiting = unchecked > 0 && !!q.data;
  if (isWaiting !== (waitingFrom != null)) setWaitingFrom(isWaiting ? now : null);
  const down = rows.filter((x) => x.r && !x.r.ok).length;
  // Nothing was checked lately: what is known is old.
  const stale =
    sites.length > 0 && sites.every((s) => (s.result ? isStale(s.result, now) : overdue));

  const watched = new Set(sites.map((x) => urlHost(x.url)));
  const fresh = q.data ? (found.data ?? []).filter((f) => !watched.has(urlHost(f.url))) : [];
  const rule = rulesQ.data ? siteRule(rulesQ.data.rules) : undefined;
  const alertOn = !!rule?.enabled;

  const haptic = (type: Haptics.NotificationFeedbackType) => {
    if (Platform.OS !== 'web') Haptics.notificationAsync(type).catch(() => {});
  };
  /** Runs with the busy mark on, tells what went wrong. */
  const act = async (key: string, work: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try {
      await work();
    } catch (e) {
      haptic(Haptics.NotificationFeedbackType.Error);
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };
  const server = () => {
    const s = getServer(id);
    if (!s) throw new Error(tr('Сервер удалён', 'The server was deleted'));
    return s;
  };

  const saveRule = async (patch: Parameters<typeof setSiteRule>[1]) => {
    // The rules as they are now: another screen or phone may have changed them.
    const { rules } = await runAgent<{ rules: AlertRule[] }>(server(), ['alerts', 'get']);
    const next = base64Encode(JSON.stringify({ rules: setSiteRule(rules, patch) }));
    await runAgent(server(), ['alerts', 'set', next], { root: true });
    rulesQ.refresh();
  };
  const add = async (list: Pick<Site, 'url' | 'keyword'>[]) => {
    await changeSites(server(), (old) => [
      ...old,
      ...list.map(({ url, keyword }, i) => ({
        id: `${newSiteId()}${i}`,
        url,
        ...(keyword ? { keyword } : {}),
      })),
    ]);
    // The first site switches the alert on, unless the user has set it already.
    if (!sites.length && rulesQ.data && !rule) await saveRule({}).catch(() => {});
    haptic(Haptics.NotificationFeedbackType.Success);
    q.refresh();
  };

  const saveForm = async ({ url, keyword }: Pick<Site, 'url' | 'keyword'>) => {
    const was = form?.site;
    if (!was) await add([{ url, keyword }]);
    else {
      // Another address starts with a clean record of checks.
      const next = {
        id: url === was.url ? was.id : newSiteId(),
        url,
        ...(keyword ? { keyword } : {}),
      };
      await changeSites(server(), (old) => old.map((s) => (s.id === was.id ? next : s)));
      haptic(Haptics.NotificationFeedbackType.Success);
      setOpened(next.id);
      q.refresh();
    }
    setForm(null);
  };

  const remove = async (s: SiteView) => {
    const sure = await confirmAction(
      tr(`Не проверять ${s.name}?`, `Stop checking ${s.name}?`),
      tr(
        'Сам сайт не изменится. Агент перестанет его проверять, история проверок удалится.',
        'The site itself does not change. The agent stops checking it and the record is deleted.',
      ),
      tr('Убрать', 'Remove'),
    );
    if (!sure) return;
    await act(s.id, async () => {
      await changeSites(server(), (old) => old.filter((x) => x.id !== s.id));
      haptic(Haptics.NotificationFeedbackType.Success);
      q.refresh();
    });
  };

  const addFound = (list: FoundSite[], key: string) => {
    const room = MAX_SITES - sites.length;
    if (room <= 0)
      return notify(
        tr('Больше нельзя', 'No more room'),
        tr(
          `Агент проверяет не больше ${MAX_SITES} сайтов.`,
          `The agent checks ${MAX_SITES} sites at most.`,
        ),
      );
    void act(key, async () => {
      await add(list.slice(0, room).map((f) => ({ url: f.url })));
      if (list.length > room)
        notify(
          tr(`Добавлено: ${room}`, `Added: ${room}`),
          tr(
            `Агент проверяет не больше ${MAX_SITES} сайтов, остальные не поместились.`,
            `The agent checks ${MAX_SITES} sites at most, the rest did not fit.`,
          ),
        );
    });
  };

  const checkNow = (s: SiteView) =>
    act(s.id, async () => {
      const r = await checkSiteNow(server(), s);
      setChecks((c) => ({ ...c, [s.id]: r }));
      haptic(
        r.ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Warning,
      );
    });

  const actionsOf = (s: SiteView): RowAction[] => [
    {
      icon: { ios: 'arrow.clockwise', android: 'refresh', web: 'refresh' },
      label: tr('Проверить', 'Check'),
      onPress: () => void checkNow(s),
    },
    {
      icon: { ios: 'safari', android: 'open_in_browser', web: 'open_in_browser' },
      label: tr('Открыть', 'Open'),
      onPress: () => void Linking.openURL(s.url).catch(() => {}),
    },
    {
      icon: { ios: 'globe', android: 'public', web: 'public' },
      label: tr('Из разных стран', 'From other countries'),
      onPress: () =>
        router.push({ pathname: '/site-check', params: { url: s.url, keyword: s.keyword ?? '' } }),
    },
    {
      icon: { ios: 'pencil', android: 'edit', web: 'edit' },
      label: tr('Изменить', 'Edit'),
      onPress: () => setForm({ site: s }),
    },
    {
      icon: { ios: 'trash', android: 'delete', web: 'delete' },
      label: tr('Убрать', 'Remove'),
      danger: true,
      onPress: () => void remove(s),
    },
  ];

  if (version.data && !ok) {
    return (
      <Screen>
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={styles.title}>
            {tr(`Нужен агент ${SITES_MIN_AGENT}`, `Agent ${SITES_MIN_AGENT} required`)}
          </ThemedText>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'Сайты проверяет агент на сервере — раз в минуту, даже когда приложение закрыто, и присылает уведомление, если сайт перестал открываться. Обновите агент на экране сервера.',
              'The agent on the server checks sites once a minute, even when the app is closed, and sends an alert if a site stops opening. Update the agent on the server screen.',
            )}
          </ThemedText>
        </View>
      </Screen>
    );
  }

  const warn = down > 0 || stale;
  return (
    <Screen
      refreshing={q.loading && !!q.data}
      onRefresh={() => {
        version.refresh();
        q.refresh();
        rulesQ.refresh();
        found.refresh();
      }}>
      {sites.length > 0 && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.row}>
            {isWaiting && !down && !stale ? (
              <ActivityIndicator />
            ) : (
              <SymbolView
                name={
                  warn
                    ? { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
                    : { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                }
                size={28}
                tintColor={down ? theme.danger : stale ? theme.warning : theme.success}
              />
            )}
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {down
                  ? `${down} ${pl(down, 'сайт не работает', 'сайта не работают', 'сайтов не работают', 'site is down', 'sites are down')}`
                  : stale
                    ? tr('Агент не проверяет сайты', 'The agent is not checking')
                    : isWaiting
                      ? tr('Идёт первая проверка', 'The first check is running')
                      : sites.length === 1
                        ? tr('Сайт работает', 'The site is up')
                        : tr('Все сайты работают', 'All sites are up')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {stale
                  ? tr(
                      'Похоже, он остановлен: свежих данных нет.',
                      'It seems to be stopped: there is no fresh data.',
                    )
                  : tr(
                      `${sites.length} ${pl(sites.length, 'сайт', 'сайта', 'сайтов', '', '')}, проверка раз в минуту`,
                      `${sites.length} ${sites.length === 1 ? 'site' : 'sites'}, checked once a minute`,
                    )}
              </ThemedText>
            </View>
          </View>
          <View style={[styles.alertRow, { borderTopColor: theme.border }]}>
            <View style={styles.flex}>
              <ThemedText style={styles.label}>
                {tr('Уведомлять о сбоях', 'Alert on outages')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {alertOn
                  ? tr('и когда сайт снова заработает', 'and when the site is back up')
                  : rulesQ.error
                    ? rulesQ.error.message
                    : tr('уведомления выключены', 'alerts are off')}
              </ThemedText>
            </View>
            {busy === 'alert' || (rulesQ.loading && !rulesQ.data) ? (
              <ActivityIndicator />
            ) : (
              <Switch
                style={styles.switch}
                value={alertOn}
                disabled={!rulesQ.data || !!busy}
                onValueChange={(v) => void act('alert', () => saveRule({ enabled: v }))}
              />
            )}
          </View>
          {alertOn && rule && (
            <View style={styles.delay}>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {tr('Если не отвечает дольше', 'If down for longer than')}
              </ThemedText>
              <SegmentedControl<number>
                value={rule.forSeconds}
                options={
                  DELAYS.some((d) => d.value === rule.forSeconds)
                    ? DELAYS
                    : [
                        ...DELAYS,
                        {
                          value: rule.forSeconds,
                          label: tr(
                            `${Math.round(rule.forSeconds / 60)} мин`,
                            `${Math.round(rule.forSeconds / 60)} min`,
                          ),
                        },
                      ].sort((a, b) => a.value - b.value)
                }
                onChange={(v) => void act('alert', () => saveRule({ forSeconds: v }))}
              />
            </View>
          )}
        </View>
      )}

      <ErrorText error={q.error ?? version.error} />
      {!q.data && !q.error && !version.error && <ScreenSkeleton sections={[5]} />}

      {q.data && !sites.length && (
        <View style={[styles.card, styles.empty, { backgroundColor: theme.backgroundElement }]}>
          <SymbolView
            name={{ ios: 'globe', android: 'public', web: 'public' }}
            size={36}
            tintColor={theme.accent}
          />
          <ThemedText style={[styles.title, styles.center]}>
            {tr('Следите за сайтами', 'Watch your sites')}
          </ThemedText>
          <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
            {tr(
              'Агент раз в минуту открывает сайт с сервера и присылает уведомление, если он не открылся, ответил ошибкой или на странице нет нужного текста.',
              'Once a minute the agent opens the site from the server and alerts you if it did not open, answered with an error or lacks the expected text.',
            )}
          </ThemedText>
        </View>
      )}

      {sites.length > 0 && (
        <View style={styles.section}>
          <ThemedText style={[styles.header, { color: theme.textSecondary }]}>
            {tr('САЙТЫ', 'SITES')}
          </ThemedText>
          <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
            {rows.map(({ site: s, r }, n) => (
              <SiteRow
                key={s.id}
                site={s}
                latest={r}
                now={now}
                busy={busy === s.id}
                first={n === 0}
                open={opened === s.id}
                onToggle={() => setOpened((x) => (x === s.id ? null : s.id))}
                actions={actionsOf(s)}
              />
            ))}
          </View>
          <ThemedText style={[styles.footer, { color: theme.textSecondary }]}>
            {tr(
              'Процент и полоски показывают последние 24 часа, один столбик — это час.',
              'The percentage and the bars show the last 24 hours, one bar is an hour.',
            )}
          </ThemedText>
        </View>
      )}

      {q.data && (
        <Button
          title={tr('Добавить сайт', 'Add site')}
          variant={sites.length || fresh.length ? 'secondary' : 'primary'}
          onPress={() => setForm({})}
        />
      )}

      {fresh.length > 0 && (
        <ListSection
          header={`${tr('Найдены на сервере', 'Found on the server')} · ${fresh.length}`}
          headerRight={
            fresh.length > 1 ? (
              busy === 'found:all' ? (
                <ActivityIndicator size="small" />
              ) : (
                <Pressable
                  hitSlop={8}
                  disabled={!!busy}
                  onPress={() => addFound(fresh, 'found:all')}>
                  <ThemedText style={{ color: theme.accent, fontSize: 13 }}>
                    {tr('Добавить все', 'Add all')}
                  </ThemedText>
                </Pressable>
              )
            ) : undefined
          }
          footer={tr(
            'Из настроек веб-сервера. Нажмите, чтобы агент начал проверять сайт.',
            'From the web server config. Tap to have the agent check the site.',
          )}>
          {fresh.slice(0, allFound ? undefined : FEW).map((f) => (
            <ListRow
              key={f.host}
              icon={{ ios: 'globe', android: 'public', web: 'public' }}
              iconColor="#0A84FF"
              title={f.url.replace(/^https?:\/\//, '')}
              subtitle={f.url.startsWith('https') ? f.source : `${f.source}, http`}
              right={
                busy === `found:${f.host}` ? (
                  <ActivityIndicator />
                ) : (
                  <SymbolView
                    name={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
                    size={24}
                    tintColor={theme.accent}
                  />
                )
              }
              onPress={busy ? undefined : () => addFound([f], `found:${f.host}`)}
            />
          ))}
          {fresh.length > FEW && (
            <ListRow
              key="all"
              icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
              iconColor="#8E8E93"
              title={
                allFound
                  ? tr('Свернуть', 'Show fewer')
                  : tr(`Показать все: ${fresh.length}`, `Show all: ${fresh.length}`)
              }
              right={<FoldIcon open={allFound} />}
              onPress={() => setAllFound((x) => !x)}
            />
          )}
        </ListSection>
      )}
      {found.loading && !found.data && q.data && (
        <ThemedText style={[styles.footer, { color: theme.textSecondary }]}>
          {tr('Ищу сайты в настройках веб-сервера…', 'Looking for sites in the web server config…')}
        </ThemedText>
      )}

      {q.data && (
        <ListSection>
          <ListRow
            icon={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
            iconColor="#34C759"
            title={tr('Сертификаты', 'Certificates')}
            subtitle={tr('Когда истекает HTTPS', 'When HTTPS expires')}
            onPress={() => router.push(`/server/${id}/ssl`)}
            chevron
          />
        </ListSection>
      )}

      {form && (
        <SiteForm
          site={form.site}
          taken={(d) =>
            sites.some(
              (s) =>
                s.id !== form.site?.id &&
                s.url === d.url &&
                (s.keyword ?? '') === (d.keyword ?? ''),
            )
          }
          check={async (d) => checkSiteNow(server(), d)}
          onSave={saveForm}
          onClose={() => setForm(null)}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { textAlign: 'center' },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  empty: { alignItems: 'center', paddingVertical: 24 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  label: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  small: { fontSize: 13, lineHeight: 18 },
  alertRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  switch: { alignSelf: 'center' },
  delay: { gap: 8 },
  section: { gap: 6 },
  header: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  footer: { fontSize: 13, lineHeight: 18, marginHorizontal: 16 },
  list: { borderRadius: 16, overflow: 'hidden' },
});
