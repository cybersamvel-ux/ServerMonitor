import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Linking, Platform, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { FoldIcon, ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ScreenSkeleton } from '@/components/skeleton';
import { ErrorText, Input, notify } from '@/components/ui';
import { showSheet, type SheetOption } from '@/lib/action-sheet';
import { remindersOn, setReminders, syncDomainReminders } from '@/lib/domain-reminder';
import {
  daysTo,
  dns,
  each,
  hostState,
  installWhois,
  ipsCommand,
  isPublicIp,
  isSharedZone,
  loadExtraDomains,
  lookup,
  registrable,
  registrations,
  saveExtraDomains,
  serverIps,
  type DnsView,
  type HostState,
  type Registration,
} from '@/lib/domains';
import { locale, pl, tr } from '@/lib/i18n';
import { toUnicode } from '@/lib/idn';
import { useNow } from '@/lib/maintenance';
import { requestNotificationPermission } from '@/lib/notifications';
import { isWindows, useServerPlatform } from '@/lib/platform';
import { useBusyState } from '@/lib/refresh-tracker';
import { getServer, useServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { parseDomainList } from '@/lib/site-batch';
import { DISCOVER_SITES_COMMAND, parseFoundSites, type FoundSite } from '@/lib/site-discovery';
import { validDomain } from '@/lib/ssl';

const found = (r: { stdout: string }) => parseFoundSites(r.stdout, true);
const text = (r: { stdout: string }) => r.stdout;

const SOURCE_TEXT: Record<string, string> = {
  nginx: 'nginx',
  apache: 'Apache',
  caddy: 'Caddy',
  traefik: 'Traefik',
};

const GREY = '#8E8E93';
const GREEN = '#34C759';
const ORANGE = '#FF9500';
const RED = '#FF3B30';
const COLOR: Record<HostState, string> = {
  here: GREEN,
  cdn: GREEN,
  mixed: ORANGE,
  other: ORANGE,
  none: RED,
  broken: RED,
  failed: GREY,
  unknown: GREY,
};

/** Longer lists of one domain's hostnames start folded. */
const FOLD = 8;

const dateText = (ms: number) =>
  new Date(ms).toLocaleDateString(locale, { day: 'numeric', month: 'long', year: 'numeric' });
const daysText = (n: number) => `${n} ${pl(n, 'день', 'дня', 'дней', 'day', 'days')}`;

type Problem = { key: string; title: string; text: string; color: string; open: () => void };

export default function DomainsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const now = useNow(60_000);
  const server = useServer(id);
  const platform = useServerPlatform(id);
  // Windows: no web server configs to read and no whois, only domains added by hand.
  const win = isWindows(platform);
  const w = useShellQuery(id, win ? null : DISCOVER_SITES_COMMAND, found, { root: true });
  const ips = useShellQuery(id, ipsCommand(platform), text);
  const [extra, setExtra] = useState<string[] | null>(null);
  const [input, setInput] = useState('');
  const [dnsMap, setDnsMap] = useState<Record<string, DnsView>>({});
  // undefined: being asked; null: couldn't find out.
  const [regs, setRegs] = useState<Record<string, Registration | null>>({});
  const [ns, setNs] = useState<Record<string, string[]>>({});
  const [noWhois, setNoWhois] = useState(false);
  const [installing, setInstalling] = useBusyState(false, 'installing');
  const [round, setRound] = useState(0);
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const [remind, setRemind] = useState(true);

  useEffect(() => {
    let alive = true;
    loadExtraDomains(id).then((v) => alive && setExtra(v));
    remindersOn().then((v) => alive && setRemind(v));
    return () => {
      alive = false;
    };
  }, [id]);

  const sources = new Map<string, FoundSite>();
  for (const f of w.data ?? []) if (validDomain(f.host)) sources.set(f.host, f);
  const hosts = [...new Set([...sources.keys(), ...(extra ?? [])])];
  const groups = new Map<string, string[]>();
  for (const h of hosts) groups.set(registrable(h), [...(groups.get(registrable(h)) ?? []), h]);
  for (const [z, list] of groups)
    list.sort((a, b) => Number(b === z) - Number(a === z) || a.localeCompare(b));
  const zones = [...groups.keys()].sort();
  const own = zones.filter((z) => !isSharedZone(z));
  const hostKey = [...hosts].sort().join(',');
  const zoneKey = own.join(',');
  const ipText = ips.data ?? (ips.error ? '' : null);
  const ready = (win || !!w.data || !!w.error) && extra !== null;

  // DNS of every host, from the phone.
  useEffect(() => {
    if (!ready || ipText == null || !hostKey) return;
    let alive = true;
    const run = async () => {
      const s = getServer(id);
      if (!s) return;
      const mine = await serverIps(s, ipText);
      await each(hostKey.split(','), 8, async (h) => {
        if (!alive) return;
        const v = await lookup(h, mine);
        if (alive) setDnsMap((m) => ({ ...m, [h]: v }));
      });
    };
    void run();
    return () => {
      alive = false;
    };
  }, [ready, ipText, hostKey, id, round]);

  // Registration and who runs the DNS.
  useEffect(() => {
    const list = ready && zoneKey ? zoneKey.split(',') : [];
    if (!list.length) return;
    let alive = true;
    const all: Record<string, Registration | null> = {};
    void registrations(list, {
      server: win ? undefined : getServer(id),
      force: round > 0,
      onPart: (part) => {
        Object.assign(all, part);
        if (alive) setRegs((m) => ({ ...m, ...part }));
      },
    }).then((r) => {
      if (alive) setNoWhois(r.noWhois);
      const s = getServer(id);
      if (s && alive) void syncDomainReminders(s, all);
    });
    void each(list, 4, async (z) => {
      const v = await dns(z, 'NS');
      if (alive && v) setNs((m) => ({ ...m, [z]: v.map((x) => x.toLowerCase()).sort() }));
    });
    return () => {
      alive = false;
    };
  }, [ready, zoneKey, id, round, win]);

  const add = async () => {
    const { domains, bad } = parseDomainList(input);
    if (bad.length || !domains.length)
      return notify(
        tr('Некорректный домен', 'Invalid domain'),
        `${bad.slice(0, 5).map(toUnicode).join('\n')}\n\n${tr('Например: example.com', 'For example: example.com')}`.trim(),
      );
    const fresh = domains.filter((d) => !hosts.includes(d));
    if (!fresh.length)
      return notify(
        tr('Уже в списке', 'Already in the list'),
        domains.slice(0, 5).map(toUnicode).join('\n'),
      );
    const list = [...(extra ?? []), ...fresh];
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
      notify(tr('Не установлен', 'Not installed'), e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const toggleRemind = async (on: boolean) => {
    setRemind(on);
    if (on && !(await requestNotificationPermission())) {
      setRemind(false);
      return notify(
        tr('Уведомления выключены', 'Notifications are off'),
        tr('Разрешите их в настройках телефона.', 'Allow them in the phone’s settings.'),
      );
    }
    await setReminders(on);
    const s = getServer(id);
    if (s) await syncDomainReminders(s, regs);
  };

  const refresh = () => {
    w.refresh();
    ips.refresh();
    setRound((n) => n + 1);
  };

  if (!ready)
    return (
      <Screen>
        <ScreenSkeleton sections={[1, 4, 4]} />
      </Screen>
    );

  // For "add an A record": the SSH address if it's an IP, else a public one of the server.
  const v4 = (x: string) => /^\d+(\.\d+){3}$/.test(x) && isPublicIp(x);
  const myIp = [server?.host ?? '', ...(ipText ?? '').split(/\s+/)].find(v4);

  const regOf = (z: string): Registration | null | undefined => {
    const r = regs[z];
    // Someone answers for it, so it is registered: the zone was cut in the wrong place.
    const lives =
      !!ns[z]?.length || groups.get(z)?.some((h) => dnsMap[h]?.a.length || dnsMap[h]?.aaaa.length);
    return r?.state === 'free' && lives ? null : r;
  };

  const provider = (z: string) => (ns[z]?.length ? registrable(ns[z][0]) : '');

  const copy = (value: string) => {
    void Clipboard.setStringAsync(value);
    if (Platform.OS !== 'web') void Haptics.selectionAsync();
  };

  const hostMenu = (h: string) => {
    const src = sources.get(h);
    const v = dnsMap[h];
    const st = v && hostState(v);
    const lines = [
      src
        ? tr(
            `Сайт в ${SOURCE_TEXT[src.source] ?? src.source}`,
            `Site in ${SOURCE_TEXT[src.source] ?? src.source}`,
          )
        : tr('Добавлен вручную', 'Added by hand'),
      v?.cname.length ? `CNAME: ${v.cname.join(' → ')}` : '',
      v?.a.length ? `A: ${v.a.join(', ')}` : '',
      v?.aaaa.length ? `AAAA: ${v.aaaa.join(', ')}` : '',
    ];
    const options: SheetOption[] = [];
    if (!st || !['none', 'broken'].includes(st))
      options.push({
        text: tr('Открыть сайт', 'Open site'),
        run: () => void Linking.openURL(src?.url ?? `https://${h}`),
      });
    if (myIp && st && ['none', 'other', 'mixed'].includes(st))
      options.push({
        text: tr(`Скопировать IP сервера ${myIp}`, `Copy the server’s IP ${myIp}`),
        run: () => copy(myIp),
      });
    if (src && !src.url.startsWith('https:'))
      options.push({
        text: tr('Подключить HTTPS', 'Turn on HTTPS'),
        run: () => router.push({ pathname: '/server/[id]/ssl-issue', params: { id, domains: h } }),
      });
    options.push({ text: tr('Скопировать адрес', 'Copy the hostname'), run: () => copy(h) });
    if (!src && extra?.includes(h))
      options.push({
        text: tr('Убрать из списка', 'Remove from list'),
        destructive: true,
        run: () => void remove(h),
      });
    showSheet(toUnicode(h), lines.filter(Boolean).join('\n'), options);
  };

  const zoneMenu = (z: string) => {
    const r = regOf(z);
    const lines = [
      r?.registrar && tr(`Регистратор: ${r.registrar}`, `Registrar: ${r.registrar}`),
      r?.expires && tr(`Оплачен до ${dateText(r.expires)}`, `Paid until ${dateText(r.expires)}`),
      ns[z]?.length && tr(`DNS-серверы: ${ns[z].join(', ')}`, `Name servers: ${ns[z].join(', ')}`),
    ].filter(Boolean);
    showSheet(toUnicode(z), lines.join('\n') || undefined, [
      { text: tr('Скопировать домен', 'Copy the domain'), run: () => copy(z) },
      ...(ns[z]?.length
        ? [
            {
              text: tr('Скопировать DNS-серверы', 'Copy the name servers'),
              run: () => copy(ns[z].join('\n')),
            },
          ]
        : []),
    ]);
  };

  /** The registration in a few words, and how bad it is. */
  const regText = (z: string): { text: string; color: string; bad?: string } => {
    const r = regOf(z);
    if (r === undefined) return { text: tr('узнаю срок…', 'looking up…'), color: GREY };
    if (r === null)
      return {
        text: noWhois
          ? tr('срок не узнать: на сервере нет whois', 'expiry unknown: no whois on the server')
          : tr('срок узнать не удалось', 'couldn’t find out the expiry'),
        color: GREY,
      };
    if (r.state === 'free')
      return {
        text: tr('не зарегистрирован', 'not registered'),
        color: RED,
        bad: tr(
          'домен ни на кого не зарегистрирован: его может занять кто угодно',
          'the domain isn’t registered to anyone: anybody can take it',
        ),
      };
    const left = r.expires ? daysTo(r.expires, now) : null;
    const over = left != null && left < 0;
    if (r.state === 'redemption' || over)
      return {
        text: r.expires
          ? tr(`истёк ${dateText(r.expires)}`, `expired ${dateText(r.expires)}`)
          : tr('регистрация истекла', 'registration expired'),
        color: RED,
        bad: tr(
          'регистрация истекла: продлите у регистратора, пока домен не отдали другим',
          'the registration has expired: renew it at the registrar before it goes to someone else',
        ),
      };
    if (r.state === 'hold')
      return {
        text: tr('отключён регистратором', 'switched off by the registrar'),
        color: RED,
        bad: tr(
          'домен отключён: войдите к регистратору, там будет причина (оплата или подтверждение данных)',
          'the domain is switched off: the registrar’s panel tells why (payment or contact details to confirm)',
        ),
      };
    if (left == null || !r.expires)
      return {
        text: tr('реестр не показывает срок', 'the registry doesn’t show the expiry'),
        color: GREY,
      };
    return {
      text: tr(
        `оплачен до ${dateText(r.expires)}, ещё ${daysText(left)}`,
        `paid until ${dateText(r.expires)}, ${daysText(left)} left`,
      ),
      color: left < 7 ? RED : left < 30 ? ORANGE : GREEN,
      bad:
        left < 30
          ? tr(
              `регистрация кончается через ${daysText(left)}: проверьте, что включено автопродление`,
              `the registration ends in ${daysText(left)}: check that auto-renewal is on`,
            )
          : undefined,
    };
  };

  const hostText = (h: string): string => {
    const v = dnsMap[h];
    const src = sources.get(h);
    if (!v) return tr('проверяю…', 'checking…');
    const first = [...v.a, ...v.aaaa][0];
    const where = {
      here: tr('этот сервер', 'this server'),
      cdn: tr('через Cloudflare', 'via Cloudflare'),
      mixed: tr(
        `этот сервер и ещё ${v.stray.join(', ')}`,
        `this server and also ${v.stray.join(', ')}`,
      ),
      other: tr(`другой сервер · ${first}`, `another server · ${first}`),
      none: tr('нет записи в DNS', 'no DNS record'),
      broken: tr('DNS домена не отвечает', 'the domain’s DNS doesn’t answer'),
      failed: tr('проверить не удалось', 'couldn’t check'),
      unknown: first,
    }[hostState(v)];
    return [
      where,
      src ? (src.url.startsWith('https:') ? 'HTTPS' : tr('без HTTPS', 'no HTTPS')) : '',
    ]
      .filter(Boolean)
      .join(' · ');
  };

  const problems: Problem[] = [];
  for (const z of own) {
    const r = regText(z);
    if (r.bad)
      problems.push({
        key: `reg-${z}`,
        title: toUnicode(z),
        text: r.bad,
        color: r.color,
        open: () => zoneMenu(z),
      });
  }
  for (const h of hosts) {
    const v = dnsMap[h];
    const st = v && hostState(v);
    // With the whole domain switched off there is nothing to add about its hostnames.
    if (!v || ['free', 'hold', 'redemption'].includes(regOf(registrable(h))?.state ?? '')) continue;
    const at = provider(registrable(h));
    const place = at ? tr(` (DNS у ${at})`, ` (DNS at ${at})`) : '';
    const bad =
      st === 'none'
        ? tr(
            `не откроется: нет записи в DNS. Добавьте A-запись на ${myIp ?? 'IP сервера'}${place}`,
            `won’t open: no DNS record. Add an A record to ${myIp ?? 'the server’s IP'}${place}`,
          )
        : st === 'broken'
          ? tr(
              `DNS домена отвечает ошибкой${place}: проверьте DNS-серверы у регистратора`,
              `the domain’s DNS answers with an error${place}: check the name servers at the registrar`,
            )
          : st === 'mixed'
            ? tr(
                `часть посетителей попадёт на ${v.stray.join(', ')}. Если это не ваш второй сервер, удалите лишнюю ${v.stray[0].includes(':') ? 'AAAA' : 'A'}-запись`,
                `some visitors get to ${v.stray.join(', ')}. Unless it is your second server, delete the extra ${v.stray[0].includes(':') ? 'AAAA' : 'A'} record`,
              )
            : st === 'other' && sources.has(h)
              ? tr(
                  `сайт настроен здесь, а адрес ведёт на ${[...v.a, ...v.aaaa][0]}`,
                  `the site is set up here, but the name points to ${[...v.a, ...v.aaaa][0]}`,
                )
              : '';
    if (bad)
      problems.push({
        key: `dns-${h}`,
        title: toUnicode(h),
        text: bad,
        color: COLOR[st!],
        open: () => hostMenu(h),
      });
  }
  const left = hosts.filter((h) => !dnsMap[h]).length;
  const checking = left > 0 || own.some((z) => regs[z] === undefined);
  const offline = !checking && hosts.length > 0 && hosts.every((h) => dnsMap[h].failed);

  return (
    <Screen refreshing={w.loading} onRefresh={refresh}>
      {!!w.error && <ErrorText error={w.error} />}
      {!w.error && (
        <ListSection>
          <ListRow
            icon={
              checking
                ? { ios: 'hourglass', android: 'hourglass_empty', web: 'hourglass_empty' }
                : problems.length
                  ? { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
                  : offline
                    ? { ios: 'wifi.slash', android: 'wifi_off', web: 'wifi_off' }
                    : { ios: 'checkmark.seal.fill', android: 'verified', web: 'verified' }
            }
            iconColor={
              !hosts.length || checking || offline ? GREY : problems.length ? ORANGE : GREEN
            }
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
                    : offline
                      ? tr('DNS не ответил', 'DNS didn’t respond')
                      : tr('С доменами всё в порядке', 'All domains are fine')
            }
            subtitle={
              hosts.length
                ? `${zones.length} ${pl(zones.length, 'домен', 'домена', 'доменов', 'domain', 'domains')}, ${hosts.length} ${pl(hosts.length, 'адрес', 'адреса', 'адресов', 'hostname', 'hostnames')}`
                : tr(
                    'Сайтов с доменом на сервере не нашлось. Домен можно добавить ниже.',
                    'No sites with a domain on the server. You can add one below.',
                  )
            }
            right={checking && hosts.length ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      )}

      {problems.length > 0 && (
        <ListSection header={tr('Требует внимания', 'Needs attention')}>
          {problems.map((p) => (
            <ListRow
              key={p.key}
              icon={{ ios: 'exclamationmark.circle.fill', android: 'error', web: 'error' }}
              iconColor={p.color}
              title={p.title}
              subtitle={p.text}
              onPress={p.open}
            />
          ))}
        </ListSection>
      )}

      {zones.map((z) => {
        const list = groups.get(z)!;
        const folded = list.length > FOLD && !open[z];
        const reg = regText(z);
        return (
          <ListSection key={z} header={toUnicode(z)}>
            {!isSharedZone(z) && (
              <ListRow
                key="reg"
                icon={{ ios: 'calendar', android: 'event', web: 'event' }}
                iconColor={reg.color}
                title={tr('Регистрация', 'Registration')}
                subtitle={[reg.text, provider(z) && `DNS: ${provider(z)}`]
                  .filter(Boolean)
                  .join('\n')}
                right={regs[z] === undefined ? <ActivityIndicator /> : undefined}
                onPress={() => zoneMenu(z)}
              />
            )}
            {(folded ? list.slice(0, FOLD - 2) : list).map((h) => (
              <ListRow
                key={h}
                icon={
                  sources.get(h)?.url.startsWith('https:')
                    ? { ios: 'lock.fill', android: 'lock', web: 'lock' }
                    : { ios: 'globe', android: 'public', web: 'public' }
                }
                iconColor={dnsMap[h] ? COLOR[hostState(dnsMap[h])] : GREY}
                title={toUnicode(h)}
                subtitle={hostText(h)}
                onPress={() => hostMenu(h)}
              />
            ))}
            {list.length > FOLD && (
              <ListRow
                key="fold"
                icon={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
                iconColor={GREY}
                title={
                  folded
                    ? tr(`Показать все (${list.length})`, `Show all (${list.length})`)
                    : tr('Свернуть', 'Show fewer')
                }
                right={<FoldIcon open={!folded} />}
                onPress={() => setOpen((m) => ({ ...m, [z]: folded }))}
              />
            )}
          </ListSection>
        );
      })}

      {noWhois && own.some((z) => regs[z] === null) && (
        <ListSection
          footer={tr(
            'Некоторые зоны сообщают срок только через whois, а на этом сервере его нет.',
            'Some zones tell the expiry over whois only, and this server doesn’t have it.',
          )}>
          <View style={styles.pad}>
            <Button
              title={tr('Установить whois', 'Install whois')}
              variant="secondary"
              loading={installing}
              disabled={installing}
              onPress={install}
            />
          </View>
        </ListSection>
      )}

      {own.length > 0 && Platform.OS !== 'web' && (
        <ListSection
          footer={tr(
            'Уведомление на этом телефоне за 14 и за 3 дня до конца регистрации.',
            'A notification on this phone 14 and 3 days before the registration ends.',
          )}>
          <ListRow
            icon={{ ios: 'bell.fill', android: 'notifications', web: 'notifications' }}
            iconColor={RED}
            title={tr('Напоминать о продлении', 'Remind me to renew')}
            right={<Switch value={remind} onValueChange={(v) => void toggleRemind(v)} />}
          />
        </ListSection>
      )}

      <ListSection
        header={tr('Добавить домен', 'Add a domain')}
        footer={tr(
          'Домены сайтов находятся сами. Здесь можно добавить другие, сразу несколько через запятую.',
          'Domains of the sites are found by themselves. Add others here, several at once with commas.',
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
  pad: { padding: 12 },
  flex: { flex: 1 },
  addRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
});
