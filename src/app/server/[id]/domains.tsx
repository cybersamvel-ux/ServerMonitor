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
  IPS_COMMAND,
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
import { useNow } from '@/lib/maintenance';
import { runShell } from '@/lib/agent';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { validDomain } from '@/lib/ssl';
import { parseWeb, WEB_COMMAND } from '@/lib/webserver';

const web = (r: { stdout: string }) => parseWeb(r.stdout);
const text = (r: { stdout: string }) => r.stdout;

const dateText = (ms: number) =>
  new Date(ms).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' });

type RegState = Registration | 'loading' | 'unknown';

export default function DomainsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const now = useNow(60_000);
  const w = useShellQuery(id, WEB_COMMAND, web, { root: true });
  const ips = useShellQuery(id, IPS_COMMAND, text);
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
  const ready = !!w.data && extra !== null;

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
  }, [ready, zoneKey, id, round]);

  const add = async () => {
    const d = input
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/[/:].*$/, '');
    if (!validDomain(d)) {
      Alert.alert('Некорректный домен', 'Например: example.com');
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
      await installWhois(s, w.data?.pm ?? null);
      setRound((n) => n + 1);
    } catch (e) {
      Alert.alert('Не установлен', e instanceof Error ? e.message : String(e));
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
        header="Регистрация"
        footer="Срок — по данным регистратуры (RDAP через rdap.org, с телефона). Для зон без RDAP, например .ru и .рф, — через whois с сервера. Продлевать — у вашего регистратора.">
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
                    ? 'узнаю…'
                    : r === 'unknown'
                      ? noWhois
                        ? 'нет RDAP — нужен whois на сервере'
                        : 'срок не узнать'
                      : r.expires
                        ? `${days != null && days < 0 ? 'истекла' : `до ${dateText(r.expires)} · ${days} дн.`}${r.registrar ? ` · ${r.registrar}` : ''}`
                        : 'срок не указан'
                }
                right={r === 'loading' ? <ActivityIndicator /> : undefined}
              />
            );
          })
        ) : (
          <ListRow
            icon={{ ios: 'tray', android: 'inbox', web: 'inbox' }}
            iconColor="#8E8E93"
            title="Доменов не найдено"
            subtitle="Добавьте свой ниже"
          />
        )}
        {noWhois && (
          <View style={styles.pad}>
            <Button
              title="Установить whois"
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
          footer="Проверяю с телефона через DNS-over-HTTPS (Cloudflare). «Этот сервер» — адрес совпадает с адресом сервера; за Cloudflare-прокси или балансировщиком будет «другой адрес», это нормально.">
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
                    ? 'проверяю…'
                    : v.failed
                      ? 'DNS не ответил'
                      : !addrs.length
                        ? 'нет записи — домен никуда не смотрит'
                        : `${v.here ? 'этот сервер' : v.here === false ? 'другой адрес' : ''}${v.here != null ? ' · ' : ''}${addrs.slice(0, 2).join(', ')}${v.cname.length ? ` · CNAME ${v.cname[0]}` : ''}`
                }
                onPress={() =>
                  showSheet(h, undefined, [
                    {
                      text: 'Выпустить сертификат',
                      run: () =>
                        router.push({
                          pathname: '/server/[id]/ssl-issue',
                          params: { id, domains: h },
                        }),
                    },
                    ...(mine
                      ? [{ text: 'Убрать из списка', destructive: true, run: () => remove(h) }]
                      : []),
                  ])
                }
              />
            );
          })}
        </ListSection>
      )}

      <ListSection footer="Домены из конфигов nginx, Apache и Caddy подхватываются сами. Добавленные вручную хранятся на телефоне.">
        <View style={[styles.pad, styles.addRow]}>
          <View style={styles.flex}>
            <Input
              value={input}
              onChangeText={setInput}
              placeholder="Добавить домен"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              onSubmitEditing={add}
              returnKeyType="done"
            />
          </View>
          <Button title="Добавить" variant="secondary" disabled={!input.trim()} onPress={add} />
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
