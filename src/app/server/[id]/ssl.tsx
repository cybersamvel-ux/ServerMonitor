import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Platform,
  Pressable,
  StyleSheet,
  View,
} from 'react-native';

import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { PanelNotice } from '@/components/panel-notice';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { locale, pl, tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  SCAN_COMMAND,
  certLevel,
  daysLeft,
  dryRun,
  enableAutoRenew,
  parseScan,
  reloadWebServer,
  renewCert,
  type Cert,
  type CertLevel,
  type SslInfo,
} from '@/lib/ssl';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseScan(r.stdout);

const SOURCE_LABEL = {
  certbot: 'certbot',
  nginx: 'nginx',
  apache: 'Apache',
  caddy: 'Caddy',
  docker: 'Docker',
  served: tr('сайт', 'site'),
};

/** «certbot, nginx», «Docker: traefik», «порт 443». */
function sourcesText(c: Cert) {
  const parts = c.sources
    .filter((s) => s !== 'served' || c.sources.length === 1)
    .map((s) =>
      s === 'docker' && c.containers?.length
        ? `Docker: ${c.containers.slice(0, 2).join(', ')}`
        : s === 'served'
          ? tr(`порт ${c.servedPort ?? 443}`, `port ${c.servedPort ?? 443}`)
          : SOURCE_LABEL[s],
    );
  return parts.join(', ');
}

/** Who renews a certificate the app can't renew with certbot. */
function renewNote(c: Cert, i: SslInfo) {
  if (c.certbotName && i.certbot) return '';
  if (c.selfSigned)
    return tr(
      'Самоподписанный: браузеры ему не доверяют, продлевать некому.',
      'Self-signed: browsers don’t trust it and nothing renews it.',
    );
  const who = c.containers?.[0] ?? (i.proxies.length === 1 ? i.proxies[0].name : null);
  if (who)
    return tr(
      `Продлевает контейнер «${who}» — приложение его не трогает.`,
      `Renewed by the “${who}” container — the app doesn’t touch it.`,
    );
  if (c.sources.includes('caddy'))
    return tr('Caddy продлевает его сам.', 'Caddy renews it itself.');
  return tr(
    'Выпущен не через certbot на этом сервере — продлевается там, где его выпустили.',
    'Not issued by certbot on this server — it’s renewed wherever it was issued.',
  );
}
const WEB_LABEL: Record<string, string> = {
  nginx: 'nginx',
  apache2: 'Apache',
  httpd: 'Apache',
  caddy: 'Caddy',
};

function daysText(d: number) {
  if (d < 0)
    return tr(
      `истёк ${-d} ${pl(-d, 'день', 'дня', 'дней', 'day', 'days')} назад`,
      `expired ${-d} ${pl(-d, 'день', 'дня', 'дней', 'day', 'days')} ago`,
    );
  if (d === 0) return tr('истекает сегодня', 'expires today');
  return `${d} ${pl(d, 'день', 'дня', 'дней', 'day', 'days')}`;
}

function dateText(ms: number) {
  return new Date(ms).toLocaleDateString(locale, {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

export default function SslScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useShellQuery(id, SCAN_COMMAND, parse, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');

  const info = q.data;
  const now = q.updatedAt ?? 0;
  const certs = info?.certs ?? [];
  const real = certs.filter((c) => !c.selfSigned);
  const nearest = real[0];
  const stale = certs.filter((c) => c.staleServed);

  const levelColor = (l: CertLevel) =>
    l === 'expired' || l === 'critical'
      ? theme.danger
      : l === 'warning'
        ? theme.warning
        : l === 'ok'
          ? theme.success
          : theme.textSecondary;

  const done = () => {
    if (Platform.OS !== 'web')
      Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
  };

  const act = async (key: string, fn: () => Promise<string | void>, okText?: string) => {
    const s = getServer(id);
    if (!s) return;
    setBusy(key);
    try {
      const res = await fn();
      done();
      if (res === 'not-due')
        Alert.alert(
          tr('Ещё рано', 'Too early'),
          tr(
            'certbot считает, что продлевать пока не нужно (больше 30 дней).',
            'certbot says renewal isn’t needed yet (more than 30 days left).',
          ),
        );
      else if (okText) Alert.alert(tr('Готово', 'Done'), okText);
    } catch (e) {
      Alert.alert(
        tr('Не получилось', 'Something went wrong'),
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const renew = (c: Cert, i: SslInfo) => {
    const s = getServer(id);
    if (!s || !c.certbotName) return;
    const d = daysLeft(c, now);
    const force = d > 30;
    Alert.alert(
      force
        ? tr('Продлить принудительно?', 'Force renewal?')
        : tr('Продлить сертификат?', 'Renew certificate?'),
      [
        tr(
          `certbot запросит новый сертификат для ${c.domains.join(', ')}.`,
          `certbot will request a new certificate for ${c.domains.join(', ')}.`,
        ),
        force
          ? tr(
              "До истечения ещё больше 30 дней, поэтому продление будет принудительным. Let's Encrypt разрешает не больше 5 одинаковых сертификатов в неделю — не злоупотребляйте.",
              "More than 30 days are left, so the renewal will be forced. Let's Encrypt allows at most 5 identical certificates per week — don’t overuse it.",
            )
          : '',
        i.webServer && WEB_LABEL[i.webServer] !== 'Caddy'
          ? tr(
              `После продления ${WEB_LABEL[i.webServer]} будет перезагружен (только после проверки конфига), соединения не обрываются.`,
              `After renewal ${WEB_LABEL[i.webServer]} will be reloaded (only after a config check); connections aren’t dropped.`,
            )
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: tr('Отмена', 'Cancel'), style: 'cancel' },
        {
          text: tr('Продлить', 'Renew'),
          onPress: () =>
            act(
              c.path,
              () => renewCert(s, c.certbotName!, { force, web: i.webServer }),
              tr('Сертификат продлён.', 'Certificate renewed.'),
            ),
        },
      ],
    );
  };

  const actions = (c: Cert) => {
    const i = info;
    const s = getServer(id);
    if (!i || !s) return;
    const items: { label: string; run: () => void; destructive?: boolean }[] = [];
    if (c.certbotName && i.certbot) {
      items.push({ label: tr('Продлить сейчас', 'Renew now'), run: () => renew(c, i) });
      items.push({
        label: tr('Проверить продление (тест)', 'Test renewal (dry run)'),
        run: () =>
          act(
            c.path,
            () => dryRun(s, c.certbotName!),
            tr(
              'Тестовое продление прошло: certbot сможет продлить сертификат сам.',
              'Test renewal passed: certbot will be able to renew the certificate on its own.',
            ),
          ),
      });
    }
    if (c.staleServed && i.webServer)
      items.push({
        label: tr(`Перезагрузить ${WEB_LABEL[i.webServer]}`, `Reload ${WEB_LABEL[i.webServer]}`),
        run: () =>
          act(
            c.path,
            () => reloadWebServer(s, i.webServer),
            tr(
              'Веб-сервер перезагружен и отдаёт новый сертификат.',
              'Web server reloaded and now serves the new certificate.',
            ),
          ),
      });
    items.push({
      label: tr('Скопировать домены', 'Copy domains'),
      run: () => {
        Clipboard.setStringAsync(c.domains.join('\n')).then(done);
      },
    });
    const title = c.domains[0] ?? c.path;
    const note = renewNote(c, i);
    const where = c.path.startsWith('served:')
      ? tr(`отдаётся на порту ${c.servedPort ?? 443}`, `served on port ${c.servedPort ?? 443}`)
      : c.path;
    const message = `${c.issuerLabel} · ${tr('до', 'until')} ${dateText(c.notAfter)}\n${where}${note ? `\n\n${note}` : ''}`;
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          message,
          options: [...items.map((x) => x.label), tr('Отмена', 'Cancel')],
          cancelButtonIndex: items.length,
        },
        (idx) => items[idx]?.run(),
      );
    } else {
      Alert.alert(title, message, [
        ...items.map((x) => ({ text: x.label, onPress: x.run })),
        { text: tr('Отмена', 'Cancel'), style: 'cancel' as const },
      ]);
    }
  };

  const nearestLevel = nearest ? certLevel(nearest, now) : null;
  const headColor = !info
    ? theme.textSecondary
    : nearestLevel
      ? levelColor(nearestLevel)
      : theme.textSecondary;

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <PanelNotice serverId={id} area="ssl" />
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.head}>
          <View style={[styles.icon, { backgroundColor: headColor }]}>
            <SymbolView
              name={{ ios: 'lock.fill', android: 'lock', web: 'lock' }}
              size={20}
              tintColor="#fff"
            />
          </View>
          <View style={styles.flex}>
            <ThemedText style={styles.title}>
              {!info
                ? tr('Ищу сертификаты…', 'Looking for certificates…')
                : certs.length
                  ? `${certs.length} ${pl(certs.length, 'сертификат', 'сертификата', 'сертификатов', 'certificate', 'certificates')}`
                  : tr('Сертификатов не найдено', 'No certificates found')}
            </ThemedText>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              {!info
                ? 'Let’s Encrypt, nginx, Apache, Caddy'
                : nearest
                  ? tr(
                      `ближайший истекает ${daysLeft(nearest, now) < 0 ? '' : 'через '}${daysText(daysLeft(nearest, now))} · ${nearest.domains[0] ?? ''}`,
                      `${daysLeft(nearest, now) < 0 ? 'nearest: ' : 'nearest expires in '}${daysText(daysLeft(nearest, now))} · ${nearest.domains[0] ?? ''}`,
                    )
                  : certs.length
                    ? tr('только самоподписанные', 'self-signed only')
                    : info.probe?.ports.length
                      ? tr(
                          `Порт ${info.probe.ports.join(', ')} не отвечает по TLS`,
                          `Port ${info.probe.ports.join(', ')} doesn’t answer over TLS`,
                        )
                      : tr(
                          'Сервер не принимает HTTPS-соединения (порт 443 не открыт)',
                          'The server doesn’t accept HTTPS connections (port 443 isn’t open)',
                        )}
            </ThemedText>
          </View>
        </View>

        {info?.certbot && (
          <View style={[styles.subRow, { borderTopColor: theme.border }]}>
            <SymbolView
              name={{
                ios: info.autoRenew ? 'checkmark.circle.fill' : 'exclamationmark.triangle.fill',
                android: info.autoRenew ? 'check_circle' : 'warning',
                web: info.autoRenew ? 'check_circle' : 'warning',
              }}
              size={20}
              tintColor={info.autoRenew ? theme.success : theme.warning}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.rowTitle}>
                {info.autoRenew
                  ? tr('Автопродление включено', 'Auto-renewal on')
                  : tr('Автопродление выключено', 'Auto-renewal off')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {info.autoRenew
                  ? tr(
                      'certbot сам продлевает сертификаты за 30 дней до конца',
                      'certbot renews certificates 30 days before they expire',
                    )
                  : tr(
                      'Сертификаты Let’s Encrypt живут 90 дней — без продления сайт перестанет открываться',
                      'Let’s Encrypt certificates last 90 days — without renewal the site will stop opening',
                    )}
              </ThemedText>
            </View>
            {!info.autoRenew && info.timerUnit && (
              <Pressable
                disabled={!!busy}
                onPress={() => {
                  const s = getServer(id);
                  if (s && info.timerUnit)
                    act(
                      'timer',
                      () => enableAutoRenew(s, info.timerUnit!),
                      tr('Автопродление включено.', 'Auto-renewal enabled.'),
                    );
                }}
                hitSlop={8}>
                {busy === 'timer' ? (
                  <ActivityIndicator />
                ) : (
                  <ThemedText style={[styles.link, { color: theme.accent }]}>
                    {tr('Включить', 'Enable')}
                  </ThemedText>
                )}
              </Pressable>
            )}
          </View>
        )}
      </View>

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ScreenSkeleton card={90} sections={[4]} />}

      {stale.length > 0 && info?.webServer && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.head}>
            <SymbolView
              name={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
              size={22}
              tintColor={theme.warning}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.rowTitle}>
                {tr('Сайт отдаёт старый сертификат', 'The site serves an old certificate')}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {tr(
                  `Сертификат продлён, но ${WEB_LABEL[info.webServer]} его ещё не подхватил: посетители видят копию до ${dateText(stale[0].staleServed!.notAfter)}.`,
                  `The certificate was renewed, but ${WEB_LABEL[info.webServer]} hasn’t picked it up yet: visitors see the copy valid until ${dateText(stale[0].staleServed!.notAfter)}.`,
                )}
              </ThemedText>
            </View>
          </View>
          <Pressable
            disabled={!!busy}
            onPress={() => {
              const s = getServer(id);
              if (s)
                act(
                  'reload',
                  () => reloadWebServer(s, info.webServer),
                  tr('Веб-сервер перезагружен.', 'Web server reloaded.'),
                );
            }}
            style={({ pressed }) => [
              styles.button,
              { backgroundColor: theme.accent, opacity: busy ? 0.4 : pressed ? 0.8 : 1 },
            ]}>
            {busy === 'reload' ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <ThemedText style={styles.buttonText}>
                {tr(
                  `Перезагрузить ${WEB_LABEL[info.webServer]}`,
                  `Reload ${WEB_LABEL[info.webServer]}`,
                )}
              </ThemedText>
            )}
          </Pressable>
        </View>
      )}

      {certs.length > 0 && (
        <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
          {certs.map((c, i) => {
            const level = certLevel(c, now);
            const color = levelColor(level);
            const d = daysLeft(c, now);
            return (
              <Pressable
                key={c.fingerprint || c.path}
                disabled={!!busy}
                onPress={() => actions(c)}
                style={({ pressed }) => [
                  styles.row,
                  i > 0 && styles.rowLine,
                  { borderTopColor: theme.border },
                  pressed && { backgroundColor: theme.backgroundSelected },
                ]}>
                <View style={styles.flex}>
                  <ThemedText style={styles.domain} numberOfLines={1}>
                    {c.domains[0] ?? c.path.split('/').pop()}
                    {c.domains.length > 1 && (
                      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                        {`  +${c.domains.length - 1}`}
                      </ThemedText>
                    )}
                  </ThemedText>
                  <ThemedText
                    style={[styles.small, { color: theme.textSecondary }]}
                    numberOfLines={1}>
                    {`${c.issuerLabel} · ${sourcesText(c)} · ${tr('до', 'until')} ${dateText(c.notAfter)}`}
                  </ThemedText>
                  {c.staleServed && (
                    <ThemedText style={[styles.small, { color: theme.warning }]}>
                      {tr('сайт отдаёт старую копию', 'site serves an old copy')}
                    </ThemedText>
                  )}
                </View>
                {busy === c.path ? (
                  <ActivityIndicator />
                ) : (
                  <View style={[styles.pill, { backgroundColor: `${color}22` }]}>
                    <ThemedText style={[styles.pillText, { color }]}>
                      {c.selfSigned
                        ? tr('свой', 'self')
                        : d < 0
                          ? tr('истёк', 'expired')
                          : daysText(d)}
                    </ThemedText>
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>
      )}

      {info && (
        <Pressable
          onPress={() => router.push({ pathname: '/server/[id]/ssl-issue', params: { id } })}
          style={({ pressed }) => [
            styles.list,
            styles.row,
            { backgroundColor: pressed ? theme.backgroundSelected : theme.backgroundElement },
          ]}>
          <SymbolView
            name={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
            size={22}
            tintColor={theme.accent}
          />
          <View style={styles.flex}>
            <ThemedText style={styles.rowTitle}>
              {tr('Выпустить сертификат', 'Issue certificate')}
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                'Бесплатный Let’s Encrypt: через nginx, Apache, Caddy или Traefik — в том числе в Docker',
                'Free Let’s Encrypt: via nginx, Apache, Caddy or Traefik — Docker included',
              )}
            </ThemedText>
          </View>
          <SymbolView
            name={{ ios: 'chevron.right', android: 'chevron_right', web: 'chevron_right' }}
            size={14}
            tintColor={theme.textSecondary}
          />
        </Pressable>
      )}

      {info && (
        <ThemedText style={[styles.small, styles.footer, { color: theme.textSecondary }]}>
          {tr(
            `Где искали: certbot, конфиги nginx/Apache/Caddy, тома Docker-контейнеров и что сервер отдаёт на портах ${info.probe?.ports.length ? info.probe.ports.join(', ') : '443/8443'}${info.probe ? ` (доменов: ${info.probe.domains})` : ''}.\nО скором истечении (за 14 дней) напомнит агент — правило «SSL-сертификат» в алертах.`,
            `Looks for Let’s Encrypt (certbot) certificates, those in nginx, Apache and Caddy configs, in Docker container volumes, and what the server actually serves on ports ${info.probe?.ports.length ? info.probe.ports.join(', ') : '443/8443'}${info.probe ? ` (domains checked: ${info.probe.domains})` : ''}. The agent sends an alert 14 days before expiry — the “SSL certificate” rule on the alerts screen.`,
          )}
        </ThemedText>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 12 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  link: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  rowTitle: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  subRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  button: { height: 44, borderRadius: 12, alignItems: 'center', justifyContent: 'center' },
  buttonText: { color: '#fff', fontSize: 15, lineHeight: 20, fontWeight: '600' },
  list: { borderRadius: 16, overflow: 'hidden' },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 11,
    minHeight: 58,
  },
  rowLine: { borderTopWidth: StyleSheet.hairlineWidth },
  domain: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  pill: { paddingHorizontal: 8, height: 24, borderRadius: 12, justifyContent: 'center' },
  pillText: { fontSize: 13, lineHeight: 16, fontWeight: '600', fontVariant: ['tabular-nums'] },
  footer: { textAlign: 'center', paddingHorizontal: 16 },
});
