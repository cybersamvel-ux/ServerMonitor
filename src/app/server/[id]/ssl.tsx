import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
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
import { useTheme } from '@/hooks/use-theme';
import { plural } from '@/lib/format';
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

const parse = (r: { stdout: string }) => parseScan(r.stdout);

const SOURCE_LABEL = {
  certbot: 'certbot',
  nginx: 'nginx',
  apache: 'Apache',
  caddy: 'Caddy',
  docker: 'Docker',
  served: 'сайт',
};

/** «certbot, nginx», «Docker: traefik», «порт 443». */
function sourcesText(c: Cert) {
  const parts = c.sources
    .filter((s) => s !== 'served' || c.sources.length === 1)
    .map((s) =>
      s === 'docker' && c.containers?.length
        ? `Docker: ${c.containers.slice(0, 2).join(', ')}`
        : s === 'served'
          ? `порт ${c.servedPort ?? 443}`
          : SOURCE_LABEL[s],
    );
  return parts.join(', ');
}

/** Who renews a certificate the app can't renew with certbot. */
function renewNote(c: Cert, i: SslInfo) {
  if (c.certbotName && i.certbot) return '';
  if (c.selfSigned) return 'Самоподписанный: браузеры ему не доверяют, продлевать некому.';
  const who = c.containers?.[0] ?? (i.proxies.length === 1 ? i.proxies[0].name : null);
  if (who) return `Продлевает контейнер «${who}» — приложение его не трогает.`;
  if (c.sources.includes('caddy')) return 'Caddy продлевает его сам.';
  return 'Выпущен не через certbot на этом сервере — продлевается там, где его выпустили.';
}
const WEB_LABEL: Record<string, string> = {
  nginx: 'nginx',
  apache2: 'Apache',
  httpd: 'Apache',
  caddy: 'Caddy',
};

function daysText(d: number) {
  if (d < 0) return `истёк ${-d} ${plural(-d, 'день', 'дня', 'дней')} назад`;
  if (d === 0) return 'истекает сегодня';
  return `${d} ${plural(d, 'день', 'дня', 'дней')}`;
}

function dateText(ms: number) {
  return new Date(ms).toLocaleDateString('ru-RU', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

export default function SslScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useShellQuery(id, SCAN_COMMAND, parse, { root: true });
  const [busy, setBusy] = useState<string | null>(null);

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
        Alert.alert('Ещё рано', 'certbot считает, что продлевать пока не нужно (больше 30 дней).');
      else if (okText) Alert.alert('Готово', okText);
    } catch (e) {
      Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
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
      force ? 'Продлить принудительно?' : 'Продлить сертификат?',
      [
        `certbot запросит новый сертификат для ${c.domains.join(', ')}.`,
        force
          ? "До истечения ещё больше 30 дней, поэтому продление будет принудительным. Let's Encrypt разрешает не больше 5 одинаковых сертификатов в неделю — не злоупотребляйте."
          : '',
        i.webServer && WEB_LABEL[i.webServer] !== 'Caddy'
          ? `После продления ${WEB_LABEL[i.webServer]} будет перезагружен (только после проверки конфига), соединения не обрываются.`
          : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Продлить',
          onPress: () =>
            act(
              c.path,
              () => renewCert(s, c.certbotName!, { force, web: i.webServer }),
              'Сертификат продлён.',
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
      items.push({ label: 'Продлить сейчас', run: () => renew(c, i) });
      items.push({
        label: 'Проверить продление (тест)',
        run: () =>
          act(
            c.path,
            () => dryRun(s, c.certbotName!),
            'Тестовое продление прошло: certbot сможет продлить сертификат сам.',
          ),
      });
    }
    if (c.staleServed && i.webServer)
      items.push({
        label: `Перезагрузить ${WEB_LABEL[i.webServer]}`,
        run: () =>
          act(
            c.path,
            () => reloadWebServer(s, i.webServer),
            'Веб-сервер перезагружен и отдаёт новый сертификат.',
          ),
      });
    items.push({
      label: 'Скопировать домены',
      run: () => {
        Clipboard.setStringAsync(c.domains.join('\n')).then(done);
      },
    });
    const title = c.domains[0] ?? c.path;
    const note = renewNote(c, i);
    const where = c.path.startsWith('served:')
      ? `отдаётся на порту ${c.servedPort ?? 443}`
      : c.path;
    const message = `${c.issuerLabel} · до ${dateText(c.notAfter)}\n${where}${note ? `\n\n${note}` : ''}`;
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title,
          message,
          options: [...items.map((x) => x.label), 'Отмена'],
          cancelButtonIndex: items.length,
        },
        (idx) => items[idx]?.run(),
      );
    } else {
      Alert.alert(title, message, [
        ...items.map((x) => ({ text: x.label, onPress: x.run })),
        { text: 'Отмена', style: 'cancel' as const },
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
                ? 'Ищу сертификаты…'
                : certs.length
                  ? `${certs.length} ${plural(certs.length, 'сертификат', 'сертификата', 'сертификатов')}`
                  : 'Сертификатов не найдено'}
            </ThemedText>
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              {!info
                ? 'Let’s Encrypt, nginx, Apache, Caddy'
                : nearest
                  ? `ближайший истекает ${daysLeft(nearest, now) < 0 ? '' : 'через '}${daysText(daysLeft(nearest, now))} · ${nearest.domains[0] ?? ''}`
                  : certs.length
                    ? 'только самоподписанные'
                    : info.probe?.ports.length
                      ? `Порт ${info.probe.ports.join(', ')} не отвечает по TLS`
                      : 'Сервер не принимает HTTPS-соединения (порт 443 не открыт)'}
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
                {info.autoRenew ? 'Автопродление включено' : 'Автопродление выключено'}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {info.autoRenew
                  ? 'certbot сам продлевает сертификаты за 30 дней до конца'
                  : 'Сертификаты Let’s Encrypt живут 90 дней — без продления сайт перестанет открываться'}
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
                      'Автопродление включено.',
                    );
                }}
                hitSlop={8}>
                {busy === 'timer' ? (
                  <ActivityIndicator />
                ) : (
                  <ThemedText style={[styles.link, { color: theme.accent }]}>Включить</ThemedText>
                )}
              </Pressable>
            )}
          </View>
        )}
      </View>

      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator style={styles.loader} />}

      {stale.length > 0 && info?.webServer && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.head}>
            <SymbolView
              name={{ ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }}
              size={22}
              tintColor={theme.warning}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.rowTitle}>Сайт отдаёт старый сертификат</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {`Сертификат продлён, но ${WEB_LABEL[info.webServer]} его ещё не подхватил: посетители видят копию до ${dateText(stale[0].staleServed!.notAfter)}.`}
              </ThemedText>
            </View>
          </View>
          <Pressable
            disabled={!!busy}
            onPress={() => {
              const s = getServer(id);
              if (s)
                act('reload', () => reloadWebServer(s, info.webServer), 'Веб-сервер перезагружен.');
            }}
            style={({ pressed }) => [
              styles.button,
              { backgroundColor: theme.accent, opacity: busy ? 0.4 : pressed ? 0.8 : 1 },
            ]}>
            {busy === 'reload' ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <ThemedText style={styles.buttonText}>
                {`Перезагрузить ${WEB_LABEL[info.webServer]}`}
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
                    {`${c.issuerLabel} · ${sourcesText(c)} · до ${dateText(c.notAfter)}`}
                  </ThemedText>
                  {c.staleServed && (
                    <ThemedText style={[styles.small, { color: theme.warning }]}>
                      сайт отдаёт старую копию
                    </ThemedText>
                  )}
                </View>
                {busy === c.path ? (
                  <ActivityIndicator />
                ) : (
                  <View style={[styles.pill, { backgroundColor: `${color}22` }]}>
                    <ThemedText style={[styles.pillText, { color }]}>
                      {c.selfSigned ? 'свой' : d < 0 ? 'истёк' : daysText(d)}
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
            <ThemedText style={styles.rowTitle}>Выпустить сертификат</ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              Let’s Encrypt для нового домена — certbot сам настроит nginx или Apache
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
          {`Ищутся сертификаты Let’s Encrypt (certbot), из конфигов nginx и Apache, Caddy, из томов Docker-контейнеров, а также то, что сервер реально отдаёт на портах ${info.probe?.ports.length ? info.probe.ports.join(', ') : '443/8443'}${info.probe ? ` (проверено доменов: ${info.probe.domains})` : ''}. Уведомление за 14 дней до истечения присылает агент — правило «SSL-сертификат» на экране алертов.`}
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
