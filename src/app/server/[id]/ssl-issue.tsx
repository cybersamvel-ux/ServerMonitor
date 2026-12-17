import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Field, Input } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { IPS_COMMAND, lookup, serverIps, type DnsView } from '@/lib/domains';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  installCertbot,
  ISSUE_PRECHECK,
  issueCert,
  parsePrecheck,
  validDomain,
  type IssuePlugin,
} from '@/lib/ssl';
import { parseWeb, WEB_COMMAND } from '@/lib/webserver';

const pre = (r: { stdout: string }) => parsePrecheck(r.stdout);
const web = (r: { stdout: string }) => parseWeb(r.stdout);
const text = (r: { stdout: string }) => r.stdout;

const PLUGIN_TEXT: Record<IssuePlugin, string> = {
  nginx: 'nginx',
  apache: 'Apache',
  standalone: 'Отдельно',
};

export default function SslIssueScreen() {
  const params = useLocalSearchParams<{ id: string; domains?: string }>();
  const id = params.id;
  const theme = useTheme();
  const p = useShellQuery(id, ISSUE_PRECHECK, pre, { root: true });
  const w = useShellQuery(id, WEB_COMMAND, web, { root: true });
  const ips = useShellQuery(id, IPS_COMMAND, text);
  const [input, setInput] = useState(params.domains?.replace(/,/g, ', ') ?? '');
  const [email, setEmail] = useState('');
  const [plugin, setPlugin] = useState<IssuePlugin | null>(null);
  const [redirect, setRedirect] = useState(true);
  const [busy, setBusy] = useState<'install' | 'issue' | null>(null);
  const [dnsMap, setDnsMap] = useState<Record<string, DnsView>>({});

  const domains = input
    .split(/[\s,]+/)
    .map((d) => d.trim().toLowerCase())
    .filter(Boolean);
  const bad = domains.filter((d) => !validDomain(d));

  // Domains in web server configs that serve plain http only.
  const suggest = [
    ...new Set(
      (w.data?.sites ?? [])
        .filter((s) => s.enabled && !s.ssl && s.kind !== 'caddy')
        .flatMap((s) => s.names)
        .filter((n) => validDomain(n)),
    ),
  ].filter((d) => !domains.includes(d));

  const pc = p.data;
  const webKind = w.data?.servers.find((s) => s.active)?.kind;
  const auto: IssuePlugin =
    webKind === 'nginx'
      ? 'nginx'
      : webKind === 'apache2' || webKind === 'httpd'
        ? 'apache'
        : 'standalone';
  const chosen = plugin ?? auto;
  const pluginOptions = (['nginx', 'apache', 'standalone'] as IssuePlugin[]).filter(
    (x) => x === auto || pc?.plugins.includes(x),
  );
  const needInstall =
    pc && (!pc.certbot || (chosen !== 'standalone' && !pc.plugins.includes(chosen)));

  // DNS check of what's typed, from the phone.
  const key = domains.filter(validDomain).join(',');
  const ipText = ips.data ?? null;
  useEffect(() => {
    if (!key || ipText == null) return;
    let alive = true;
    const t = setTimeout(async () => {
      const s = getServer(id);
      if (!s) return;
      const mine = await serverIps(s, ipText);
      const list = key.split(',');
      const res = await Promise.all(list.map((d) => lookup(d, mine)));
      if (alive)
        setDnsMap((m) => ({ ...m, ...Object.fromEntries(list.map((d, i) => [d, res[i]])) }));
    }, 600);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [key, ipText, id]);

  const install = async () => {
    const s = getServer(id);
    if (!s || !pc) return;
    setBusy('install');
    try {
      await installCertbot(s, pc.pm, chosen);
      p.refresh();
    } catch (e) {
      Alert.alert('Не установлен', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const issue = async () => {
    const s = getServer(id);
    if (!s) return;
    setBusy('issue');
    try {
      await issueCert(s, { domains, email, plugin: chosen, redirect });
      Alert.alert(
        'Сертификат выпущен',
        `${domains.join(', ')}\nДействует 90 дней, certbot продлит его сам.`,
        [{ text: 'OK', onPress: () => router.back() }],
      );
    } catch (e) {
      Alert.alert('Не выпущен', e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  if (!pc || !w.data)
    return (
      <Screen>
        <ErrorText error={p.error ?? w.error} />
        {(p.loading || w.loading) && <ActivityIndicator style={styles.loader} />}
      </Screen>
    );

  const notHere = domains.filter((d) => dnsMap[d]?.here === false || dnsMap[d]?.a.length === 0);

  return (
    <Screen>
      <ListSection
        header="Домены"
        footer="Бесплатный сертификат Let’s Encrypt на 90 дней с автопродлением. Домен должен уже смотреть на этот сервер (A-запись), а порт 80 — быть открыт.">
        <View style={styles.pad}>
          <Input
            value={input}
            onChangeText={setInput}
            placeholder="example.com, www.example.com"
            autoCapitalize="none"
            autoCorrect={false}
            keyboardType="url"
          />
        </View>
        {domains.map((d) => {
          const v = dnsMap[d];
          return (
            <ListRow
              key={d}
              icon={{ ios: 'network', android: 'language', web: 'language' }}
              iconColor={
                !validDomain(d)
                  ? '#FF3B30'
                  : !v
                    ? '#8E8E93'
                    : v.here
                      ? '#34C759'
                      : v.here === false || !v.a.length
                        ? '#FF9500'
                        : '#8E8E93'
              }
              title={d}
              subtitle={
                !validDomain(d)
                  ? 'некорректное имя'
                  : !v
                    ? 'проверяю DNS…'
                    : v.failed
                      ? 'DNS не проверить'
                      : !v.a.length && !v.aaaa.length
                        ? 'нет A-записи — Let’s Encrypt не найдёт сервер'
                        : v.here
                          ? `смотрит на этот сервер (${[...v.a, ...v.aaaa][0]})`
                          : v.here === false
                            ? `смотрит на ${[...v.a, ...v.aaaa].join(', ')} — не на этот сервер`
                            : [...v.a, ...v.aaaa].join(', ')
              }
            />
          );
        })}
      </ListSection>

      {suggest.length > 0 && (
        <ListSection header="Сайты без HTTPS">
          {suggest.slice(0, 15).map((d) => (
            <ListRow
              key={d}
              icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
              iconColor="#007AFF"
              title={d}
              onPress={() =>
                setInput((v) => (v.trim() ? `${v.trim().replace(/,$/, '')}, ${d}` : d))
              }
            />
          ))}
        </ListSection>
      )}

      <ListSection
        header="Как подключить"
        footer={
          chosen === 'standalone'
            ? pc.port80
              ? 'Порт 80 занят другой программой — отдельный режим не сработает. Настройте сайт в nginx или Apache.'
              : 'certbot сам ненадолго займёт порт 80. Сертификат появится в /etc/letsencrypt/live — подключите его к своей программе.'
            : `certbot сам пропишет сертификат в конфиг ${PLUGIN_TEXT[chosen]} и перезагрузит его.`
        }>
        <View style={styles.pad}>
          <SegmentedControl<IssuePlugin>
            value={chosen}
            options={pluginOptions.map((x) => ({ value: x, label: PLUGIN_TEXT[x] }))}
            onChange={setPlugin}
          />
        </View>
        {chosen !== 'standalone' && (
          <View style={[styles.pad, styles.switchRow]}>
            <ThemedText style={styles.flex}>Перенаправлять http на https</ThemedText>
            <Switch value={redirect} onValueChange={setRedirect} />
          </View>
        )}
      </ListSection>

      {!pc.account && (
        <ListSection footer="Let’s Encrypt пришлёт письмо, если продление сломается. Можно оставить пустым.">
          <View style={styles.pad}>
            <Field label="Email для уведомлений">
              <Input
                value={email}
                onChangeText={setEmail}
                placeholder="you@example.com"
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="email-address"
              />
            </Field>
          </View>
        </ListSection>
      )}

      <View style={styles.actions}>
        {needInstall ? (
          <>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {pc.certbot
                ? `У certbot нет модуля для ${PLUGIN_TEXT[chosen]}.`
                : 'certbot не установлен.'}
            </ThemedText>
            <Button
              title={pc.certbot ? 'Установить модуль' : 'Установить certbot'}
              loading={busy === 'install'}
              disabled={!!busy || !pc.pm}
              onPress={install}
            />
          </>
        ) : (
          <>
            {notHere.length > 0 && (
              <ThemedText style={[styles.small, { color: theme.warning }]}>
                {`${notHere.join(', ')} не смотрит на этот сервер — выпуск, скорее всего, не пройдёт.`}
              </ThemedText>
            )}
            <Button
              title="Выпустить сертификат"
              loading={busy === 'issue'}
              disabled={!!busy || !domains.length || bad.length > 0}
              onPress={issue}
            />
            <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
              Нажимая, вы принимаете условия Let’s Encrypt (Subscriber Agreement). Выпуск занимает
              до минуты.
            </ThemedText>
          </>
        )}
      </View>
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  pad: { padding: 12 },
  flex: { flex: 1 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  actions: { gap: 10, paddingHorizontal: 4 },
  small: { fontSize: 13, lineHeight: 18 },
  center: { textAlign: 'center' },
});
