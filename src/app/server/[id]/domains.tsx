import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText, Input } from '@/components/ui';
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
import { parseWeb, WEB_COMMAND } from '@/lib/webserver';
import { isWindows, useServerPlatform } from '@/lib/platform';

const web = (r: { stdout: string }) => parseWeb(r.stdout);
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
  const w = useShellQuery(id, win ? null : WEB_COMMAND, web, { root: true });
  const ips = useShellQuery(id, ipsCommand(platform), text);
  const [extra, setExtra] = useState<string[] | null>(null);
  const [input, setInput] = useState('');
  const [dnsMap, setDnsMap] = useState<Record<string, DnsView>>({});
  const [reg, setReg] = useState<Record<string, RegState>>({});
  const [noWhois, setNoWhois] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let alive = true;
    loadExtraDomains(id).then((v) => alive && setExtra(v));
    return () => {
      alive = false;
    };
  }, [id]);

  const fromWeb = (w.data?.sites ?? [])
    .filter((s) => s.enabled)
    .flatMap((s) => s.names)
    .map((n) => n.toLowerCase())
    .filter(validDomain);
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
        <ActivityIndicator style={styles.loader} />
      </Screen>
    );

  return (
    <Screen refreshing={w.loading} onRefresh={refresh}>
      <ListSection
        header={tr('Регистрация', 'Registration')}
        footer={tr(
          'Срок — по данным регистратуры (RDAP через rdap.org, с телефона). Для зон без RDAP, например .ru и .рф, — через whois с сервера. Продлевать — у вашего регистратора.',
          'Expiry comes from the registry (RDAP via rdap.org, from the phone). For zones without RDAP, such as .ru, whois runs on the server. Renew with your registrar.',
        )}>
        {zones.length ? (
          zones.map((z) => {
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
                            'нет RDAP — нужен whois на сервере',
                            'no RDAP — whois needed on the server',
                          )
                        : tr('срок не узнать', 'expiry unknown')
                      : r.expires
                        ? `${days != null && days < 0 ? tr('истекла', 'expired') : tr(`до ${dateText(r.expires)} · ${days} дн.`, `until ${dateText(r.expires)} · ${days} d`)}${r.registrar ? ` · ${r.registrar}` : ''}`
                        : tr('срок не указан', 'no expiry date')
                }
                right={r === 'loading' ? <ActivityIndicator /> : undefined}
              />
            );
          })
        ) : (
          <ListRow
            icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
            iconColor="#8E8E93"
            title={tr('Доменов не найдено', 'No domains found')}
            subtitle={tr('Добавьте свой ниже', 'Add yours below')}
          />
        )}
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

      {hosts.length > 0 && (
        <ListSection
          header="DNS"
          footer={tr(
            'Проверяю с телефона через DNS-over-HTTPS (Cloudflare). «Этот сервер» — адрес совпадает с адресом сервера; за Cloudflare-прокси или балансировщиком будет «другой адрес», это нормально.',
            'Checked from the phone via DNS-over-HTTPS (Cloudflare). “This server” means the address matches the server’s; behind a Cloudflare proxy or load balancer you’ll see “other address”, which is normal.',
          )}>
          {hosts.map((h) => {
            const v = dnsMap[h];
            const addrs = v ? [...v.a, ...v.aaaa] : [];
            const mine = (extra ?? []).includes(h) && !fromWeb.includes(h);
            return (
              <ListRow
                key={h}
                icon={{ ios: 'network', android: 'language', web: 'language' }}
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
                        ? tr(
                            'нет записи — домен никуда не смотрит',
                            'no record — the domain points nowhere',
                          )
                        : `${v.here ? tr('этот сервер', 'this server') : v.here === false ? tr('другой адрес', 'other address') : ''}${v.here != null ? ' · ' : ''}${addrs.slice(0, 2).join(', ')}${v.cname.length ? ` · CNAME ${v.cname[0]}` : ''}`
                }
                onPress={() =>
                  showSheet(h, undefined, [
                    {
                      text: tr('Выпустить сертификат', 'Issue certificate'),
                      run: () =>
                        router.push({
                          pathname: '/server/[id]/ssl-issue',
                          params: { id, domains: h },
                        }),
                    },
                    ...(mine
                      ? [
                          {
                            text: tr('Убрать из списка', 'Remove from list'),
                            destructive: true,
                            run: () => remove(h),
                          },
                        ]
                      : []),
                  ])
                }
              />
            );
          })}
        </ListSection>
      )}

      <ListSection
        footer={tr(
          'Домены из конфигов nginx, Apache и Caddy подхватываются сами. Добавленные вручную хранятся на телефоне.',
          'Domains from nginx, Apache and Caddy configs are picked up automatically. Ones you add are stored on the phone.',
        )}>
        <View style={[styles.pad, styles.addRow]}>
          <View style={styles.flex}>
            <Input
              value={input}
              onChangeText={setInput}
              placeholder={tr('Добавить домен', 'Add domain')}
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
});
