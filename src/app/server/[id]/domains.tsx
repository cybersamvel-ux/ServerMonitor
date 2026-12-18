import * as Clipboard from 'expo-clipboard';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, Linking, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { showSheet } from '@/lib/action-sheet';
import {
  daysTo,
  installWhois,
  ipsCommand,
  loadExtraDomains,
  lookup,
  parseWhois,
  rdap,
  registrable,
  saveExtraDomains,
  serverIps,
  whoisCommand,
  type DnsView,
  type Registration,
} from '@/lib/domains';
import { locale, tr } from '@/lib/i18n';
import { useNow } from '@/lib/maintenance';
import { runShell } from '@/lib/agent';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { validDomain } from '@/lib/ssl';
import { DISCOVER_SITES_COMMAND, parseFoundSites } from '@/lib/site-discovery';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { useBusyState } from '@/lib/refresh-tracker';

const found = (r: { stdout: string }) => parseFoundSites(r.stdout);

const SOURCE_TEXT: Record<string, string> = {
  nginx: 'nginx',
  apache: 'Apache',
  caddy: 'Caddy',
  traefik: 'Traefik',
};
const text = (r: { stdout: string }) => r.stdout;

const dateText = (ms: number) =>
  new Date(ms).toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });

type RegState = Registration | 'loading' | 'unknown';

export default function DomainsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const now = useNow(60_000);
  const platform = useServerPlatform(id);
  // Windows: no nginx/Apache/Caddy configs to read and no whois — domains are the ones added by hand.
  const win = isWindows(platform);
  // Sites of nginx, Apache, Caddy and Traefik (host or Docker).
  const w = useShellQuery(id, win ? null : DISCOVER_SITES_COMMAND, found, { root: true });
  const ips = useShellQuery(id, ipsCommand(platform), text);
  const [extra, setExtra] = useState<string[] | null>(null);
  const [input, setInput] = useState('');
  const [dnsMap, setDnsMap] = useState<Record<string, DnsView>>({});
  const [reg, setReg] = useState<Record<string, RegState>>({});
  const [noWhois, setNoWhois] = useState(false);
  const [installing, setInstalling] = useBusyState(false, 'installing');
  const [round, setRound] = useState(0);

  useEffect(() => {
    let alive = true;
    loadExtraDomains(id).then((v) => alive && setExtra(v));
    return () => {
      alive = false;
    };
  }, [id]);

  const sources = new Map<string, { source: string; https: boolean }>();
  for (const f of w.data ?? [])
    if (validDomain(f.host) && !sources.has(f.host))
      sources.set(f.host, { source: f.source, https: f.url.startsWith('https:') });
  const fromWeb = [...sources.keys()];
  const hosts = [...new Set([...fromWeb, ...(extra ?? [])])].sort();
  const zones = [...new Set(hosts.map(registrable))].sort();
  const hostKey = hosts.join(',');
  const ipText = ips.data ?? null;
  const ready = (win || !!w.data) && extra !== null;

  // DNS of every host, from the phone.
  useEffect(() => {
    if (!ready || ipText == null || !hostKey) return;
    let alive = true;
    const t = setTimeout(async () => {
      const s = getServer(id);
      if (!s) return;
      const mine = await serverIps(s, ipText);
      const list = hostKey.split(',');
      const res = await Promise.all(list.map((h) => lookup(h, mine)));
      if (alive) setDnsMap(Object.fromEntries(list.map((h, i) => [h, res[i]])));
    }, 0);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [ready, ipText, hostKey, id, round]);

  // Registration: RDAP from the phone, whois on the server for the rest.
  const zoneKey = zones.join(',');
  useEffect(() => {
    const list = ready && zoneKey ? zoneKey.split(',') : [];
    if (!list.length) return;
    let alive = true;
    const run = async () => {
      setReg(Object.fromEntries(list.map((z) => [z, 'loading' as RegState])));
      const res = await Promise.all(list.map((z) => rdap(z)));
      if (!alive) return;
      const found: Record<string, RegState> = {};
      const missing: string[] = [];
      list.forEach((z, i) => {
        const r = res[i];
        if (r?.expires) found[z] = r;
        else missing.push(z);
      });
      setReg({ ...found, ...Object.fromEntries(missing.map((z) => [z, 'loading' as RegState])) });
      if (!missing.length) return;
      if (win) {
        setReg({ ...found, ...Object.fromEntries(missing.map((z) => [z, 'unknown' as RegState])) });
        return;
      }
      const s = getServer(id);
      if (!s) return;
      let parsed: ReturnType<typeof parseWhois> | null = null;
      try {
        parsed = parseWhois((await runShell(s, whoisCommand(missing))).stdout);
      } catch {
        parsed = null;
      }
      if (!alive) return;
      setNoWhois(parsed === 'no-whois');
      const fromWhois = Object.fromEntries(
        missing.map((z): [string, RegState] => {
          const p = parsed && parsed !== 'no-whois' ? parsed[z] : undefined;
          return [z, p?.expires ? p : 'unknown'];
        }),
      );
      setReg({ ...found, ...fromWhois });
    };
    const t = setTimeout(run, 0);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [ready, zoneKey, id, round, win]);

  const add = async () => {
    const d = input
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/[/:].*$/, '');
    if (!validDomain(d)) {
      Alert.alert(
        tr('Некорректный домен', 'Invalid domain'),
        tr('Например: example.com', 'For example: example.com'),
      );
      return;
    }
    const list = [...(extra ?? []), d];
    setExtra(list);
    setInput('');
    await saveExtraDomains(id, list);
  };

  const remove = async (d: string) => {
    const list = (extra ?? []).filter((x) => x !== d);
    setExtra(list);
    await saveExtraDomains(id, list);
  };

  const install = async () => {
    const s = getServer(id);
    if (!s) return;
    setInstalling(true);
    try {
      await installWhois(s);
      setRound((n) => n + 1);
    } catch (e) {
      Alert.alert(tr('Не установлен', 'Not installed'), e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const refresh = () => {
    w.refresh();
    ips.refresh();
    setRound((n) => n + 1);
  };

  if (!ready)
    return (
      <Screen>
        <ErrorText error={w.error} />
        {!w.error && <ScreenSkeleton sections={[4, 3]} />}
      </Screen>
    );

  // Public IPv4 for "add an A record to …": the SSH host if it's an IP, else a non-private address.
  const host = getServer(id)?.host ?? '';
  const myIp = /^\d+\.\d+\.\d+\.\d+$/.test(host)
    ? host
    : ipText
        ?.split(/\s+/)
        .find(
          (x) =>
            /^\d+\.\d+\.\d+\.\d+$/.test(x) &&
            !/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(
              x,
            ),
        );

  // What needs a look: registration running out, DNS pointing nowhere or elsewhere.
  const problems: { key: string; title: string; text: string; color: string }[] = [];
  for (const z of zones) {
    const r = reg[z];
    if (r && typeof r === 'object' && r.expires) {
      const d = daysTo(r.expires, now);
      if (d < 30)
        problems.push({
          key: `reg-${z}`,
          title: z,
          color: d < 7 ? '#FF3B30' : '#FF9500',
          text:
            d < 0
              ? tr(
                  'регистрация истекла — продлите у регистратора, иначе домен заберут',
                  'registration expired — renew it with the registrar before someone takes it',
                )
              : tr(
                  `регистрация кончается через ${d} дн. — продлите у регистратора`,
                  `registration ends in ${d} d — renew it with the registrar`,
                ),
        });
    }
  }
  for (const h of hosts) {
    const v = dnsMap[h];
    if (!v || v.failed) continue;
    if (!v.a.length && !v.aaaa.length)
      problems.push({
        key: `dns-${h}`,
        title: h,
        color: '#FF3B30',
        text: tr(
          `нет A-записи — сайт не откроется. Добавьте у DNS-провайдера A-запись на ${myIp ?? 'IP сервера'}`,
          `no A record — the site won’t open. Add an A record pointing to ${myIp ?? 'the server IP'} at your DNS provider`,
        ),
      });
    else if (v.here === false && sources.has(h))
      problems.push({
        key: `dns-${h}`,
        title: h,
        color: '#FF9500',
        text: tr(
          `смотрит на ${[...v.a, ...v.aaaa][0]}, а не на этот сервер. Если домен за Cloudflare-прокси — это нормально`,
          `points to ${[...v.a, ...v.aaaa][0]}, not this server. Behind a Cloudflare proxy that’s normal`,
        ),
      });
  }
  const checking = hosts.some((h) => !dnsMap[h]) || zones.some((z) => reg[z] === 'loading');

  const hostMenu = (h: string, mine: boolean) => {
    const src = sources.get(h);
    showSheet(h, undefined, [
      {
        text: tr('Открыть сайт', 'Open site'),
        run: () => Linking.openURL(`${src?.https ? 'https' : 'http'}://${h}`),
      },
      ...(src?.https
        ? []
        : [
            {
              text: tr('Подключить HTTPS', 'Turn on HTTPS'),
              run: () =>
                router.push({ pathname: '/server/[id]/ssl-issue', params: { id, domains: h } }),
            },
          ]),
      { text: tr('Скопировать', 'Copy'), run: () => Clipboard.setStringAsync(h) },
      ...(mine
        ? [
            {
              text: tr('Убрать из списка', 'Remove from list'),
              destructive: true,
              run: () => remove(h),
            },
          ]
        : []),
    ]);
  };

  return (
    <Screen refreshing={w.loading} onRefresh={refresh}>
      <ListSection>
        <ListRow
          icon={
            checking
              ? { ios: 'hourglass', android: 'hourglass_empty', web: 'hourglass_empty' }
              : problems.length
                ? {
                    ios: 'exclamationmark.triangle.fill',
                    android: 'warning',
                    web: 'warning',
                  }
                : { ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }
          }
          iconColor={checking ? '#8E8E93' : problems.length ? '#FF9500' : '#34C759'}
          title={
            !hosts.length
              ? tr('Доменов пока нет', 'No domains yet')
              : checking
                ? tr('Проверяю домены…', 'Checking domains…')
                : problems.length
                  ? tr(
                      `Требует внимания: ${problems.length}`,
                      `Needs attention: ${problems.length}`,
                    )
                  : tr('С доменами всё в порядке', 'All domains are fine')
          }
          subtitle={
            hosts.length
              ? tr(
                  `адресов: ${hosts.length} · доменов: ${zones.length}`,
                  `hostnames: ${hosts.length} · domains: ${zones.length}`,
                )
              : tr(
                  'Сайтов с доменом на сервере не нашлось — добавьте домен вручную внизу',
                  'No sites with a domain on the server — add one by hand below',
                )
          }
          right={checking && hosts.length ? <ActivityIndicator /> : undefined}
        />
      </ListSection>

      {problems.length > 0 && (
        <ListSection header={tr('Требует внимания', 'Needs attention')}>
          {problems.map((p) => (
            <ListRow
              key={p.key}
              icon={{
                ios: 'exclamationmark.circle.fill',
                android: 'error',
                web: 'error',
              }}
              iconColor={p.color}
              title={p.title}
              subtitle={p.text}
            />
          ))}
        </ListSection>
      )}

      {hosts.length > 0 && (
        <ListSection
          header={tr('Куда смотрят адреса', 'Where hostnames point')}
          footer={tr(
            'Зелёный — DNS ведёт на этот сервер, оранжевый — на другой адрес, красный — записи нет. Проверяется с телефона. Нажмите на адрес, чтобы открыть сайт или подключить HTTPS.',
            'Green — DNS leads to this server, orange — to another address, red — no record. Checked from the phone. Tap a hostname to open the site or turn on HTTPS.',
          )}>
          {hosts.map((h) => {
            const v = dnsMap[h];
            const addrs = v ? [...v.a, ...v.aaaa] : [];
            const src = sources.get(h);
            const mine = (extra ?? []).includes(h) && !src;
            return (
              <ListRow
                key={h}
                icon={
                  src?.https
                    ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                    : { ios: 'globe', android: 'public', web: 'public' }
                }
                iconColor={
                  !v || v.failed
                    ? '#8E8E93'
                    : !addrs.length
                      ? '#FF3B30'
                      : v.here
                        ? '#34C759'
                        : v.here === false
                          ? '#FF9500'
                          : '#8E8E93'
                }
                title={h}
                subtitle={
                  !v
                    ? tr('проверяю…', 'checking…')
                    : v.failed
                      ? tr('DNS не ответил', 'DNS didn’t respond')
                      : !addrs.length
                        ? tr('нет A-записи', 'no A record')
                        : `${v.here ? tr('этот сервер', 'this server') : v.here === false ? tr('другой сервер', 'another server') : ''}${v.here != null ? ' · ' : ''}${addrs.slice(0, 2).join(', ')}${v.cname.length ? ` · CNAME ${v.cname[0]}` : ''}`
                }
                extra={
                  <ThemedText style={styles.src}>
                    {src
                      ? tr(
                          `сайт в ${SOURCE_TEXT[src.source] ?? src.source} · ${src.https ? 'HTTPS' : 'только http'}`,
                          `site in ${SOURCE_TEXT[src.source] ?? src.source} · ${src.https ? 'HTTPS' : 'http only'}`,
                        )
                      : tr('добавлен вручную', 'added by hand')}
                  </ThemedText>
                }
                onPress={() => hostMenu(h, mine)}
              />
            );
          })}
        </ListSection>
      )}

      {zones.length > 0 && (
        <ListSection
          header={tr('Срок регистрации', 'Registration')}
          footer={tr(
            'Сколько оплачен домен у регистратора. Если не продлить — сайт пропадёт, а домен может занять кто-то другой. Данные из RDAP (с телефона), для .ru и .рф — whois с сервера.',
            'How long the domain is paid for at the registrar. If it lapses, the site disappears and someone else may take the domain. Data from RDAP (from the phone); for .ru, whois runs on the server.',
          )}>
          {zones.map((z) => {
            const r = reg[z];
            const days = r && typeof r === 'object' && r.expires ? daysTo(r.expires, now) : null;
            return (
              <ListRow
                key={z}
                icon={{ ios: 'calendar', android: 'event', web: 'event' }}
                iconColor={
                  days == null
                    ? '#8E8E93'
                    : days < 7
                      ? '#FF3B30'
                      : days < 30
                        ? '#FF9500'
                        : '#34C759'
                }
                title={z}
                subtitle={
                  r === 'loading' || !r
                    ? tr('узнаю…', 'looking up…')
                    : r === 'unknown'
                      ? noWhois
                        ? tr(
                            'срок не узнать: для этой зоны нужен whois на сервере',
                            'unknown: this zone needs whois on the server',
                          )
                        : tr('срок не узнать', 'expiry unknown')
                      : r.expires
                        ? `${days != null && days < 0 ? tr('истекла', 'expired') : tr(`оплачен до ${dateText(r.expires)} · ${days} дн.`, `paid until ${dateText(r.expires)} · ${days} d`)}${r.registrar ? ` · ${r.registrar}` : ''}`
                        : tr('срок не указан', 'no expiry date')
                }
                right={r === 'loading' ? <ActivityIndicator /> : undefined}
              />
            );
          })}
          {noWhois && (
            <View style={styles.pad}>
              <Button
                title={tr('Установить whois', 'Install whois')}
                variant="secondary"
                loading={installing}
                disabled={installing}
                onPress={install}
              />
            </View>
          )}
        </ListSection>
      )}

      <ListSection
        header={tr('Добавить домен', 'Add a domain')}
        footer={tr(
          'Домены сайтов nginx, Apache, Caddy и Traefik (и в Docker) находятся сами. Сюда — те, что живут в другом месте; список хранится на телефоне.',
          'Site domains of nginx, Apache, Caddy and Traefik (Docker too) are found automatically. Add others here; the list is kept on the phone.',
        )}>
        <View style={[styles.pad, styles.addRow]}>
          <View style={styles.flex}>
            <Input
              value={input}
              onChangeText={setInput}
              placeholder="example.com"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              onSubmitEditing={add}
              returnKeyType="done"
            />
          </View>
          <Button
            title={tr('Добавить', 'Add')}
            variant="secondary"
            disabled={!input.trim()}
            onPress={add}
          />
        </View>
      </ListSection>
    </Screen>
  );
}

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
  pad: { padding: 12 },
  flex: { flex: 1 },
  addRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  src: { fontSize: 12, lineHeight: 16, opacity: 0.6, marginTop: 2 },
});
