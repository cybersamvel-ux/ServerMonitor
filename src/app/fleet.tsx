import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { ActivityIndicator, ScrollView, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, Input } from '@/components/ui';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useHeaderInset } from '@/components/screen';
import { useTheme } from '@/hooks/use-theme';
import {
  actionLabel,
  fetchIps,
  fetchSites,
  forEachServer,
  parseServiceOutput,
  SERVICE_KINDS,
  serviceCommand,
  whereDomainPoints,
  type PerServer,
  type ServiceAction,
  type ServiceKind,
  type ServiceResult,
} from '@/lib/fleet-ops';
import { runShell } from '@/lib/agent';
import { logAction } from '@/lib/action-log';
import { groupNames, useGroupsState } from '@/lib/groups';
import { tr } from '@/lib/i18n';
import { ordered, useServers, type Server } from '@/lib/servers';
import type { FoundSite } from '@/lib/site-discovery';

type Tab = 'ips' | 'domains' | 'services';

/** Operations over many servers at once: addresses, domains, web stack services. */
export default function FleetScreen() {
  const inset = useHeaderInset();
  const theme = useTheme();
  const { servers: all } = useServers();
  const groups = useGroupsState();
  const real = useMemo(() => ordered(all).filter((s) => s.host !== 'demo'), [all]);
  const names = groupNames(real, groups);
  const [scope, setScope] = useState<string | null>(null);
  const servers = scope ? real.filter((s) => s.group === scope) : real;
  const [tab, setTab] = useState<Tab>('ips');

  return (
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={[styles.content, inset.padTop ? { paddingTop: inset.padTop } : null]}
      {...inset.scrollProps}
      keyboardShouldPersistTaps="handled">
      <Button
        title={tr('Добавить много серверов (список IP)', 'Add many servers (IP list)')}
        variant="secondary"
        onPress={() => router.push('/import-servers')}
      />
      <View style={styles.chips}>
        <Chip
          label={tr(`Все (${real.length})`, `All (${real.length})`)}
          active={!scope}
          onPress={() => setScope(null)}
        />
        {names.map((g) => (
          <Chip
            key={g}
            label={`${g} (${real.filter((s) => s.group === g).length})`}
            active={scope === g}
            onPress={() => setScope(g)}
          />
        ))}
      </View>
      <SegmentedControl
        value={tab}
        onChange={setTab}
        options={[
          { value: 'ips', label: tr('IP-адреса', 'IPs') },
          { value: 'domains', label: tr('Домены', 'Domains') },
          { value: 'services', label: tr('Службы', 'Services') },
        ]}
      />
      {tab === 'ips' && <IpsTab key={scope ?? ''} servers={servers} />}
      {tab === 'domains' && <DomainsTab key={scope ?? ''} servers={servers} />}
      {tab === 'services' && <ServicesTab key={scope ?? ''} servers={servers} />}
    </ScrollView>
  );
}

function useFleetRun<T>() {
  const [rows, setRows] = useState<PerServer<T>[]>([]);
  const [busy, setBusy] = useState(false);
  const run = async (servers: Server[], fn: (s: Server) => Promise<T>) => {
    setBusy(true);
    setRows([]);
    const got: PerServer<T>[] = [];
    await forEachServer(servers, fn, (r) => {
      got.push(r);
      setRows([...got]);
    });
    setBusy(false);
    return got;
  };
  return { rows, busy, run };
}

const open = (s: Server) => router.push(`/server/${s.id}`);

function IpsTab({ servers }: { servers: Server[] }) {
  const theme = useTheme();
  const { rows, busy, run } = useFleetRun<string[]>();
  const [find, setFind] = useState('');
  const q = find.trim();
  const shown = q
    ? rows.filter(
        (r) =>
          r.data?.some((ip) => ip.includes(q)) ||
          r.server.name.toLowerCase().includes(q.toLowerCase()),
      )
    : rows;
  const allIps = rows.flatMap((r) => r.data ?? []);
  return (
    <>
      <Button
        title={tr(`Собрать адреса (${servers.length})`, `Collect addresses (${servers.length})`)}
        loading={busy}
        disabled={!servers.length || busy}
        onPress={() => run(servers, fetchIps)}
      />
      {rows.length > 0 && (
        <Input
          value={find}
          onChangeText={setFind}
          placeholder={tr('Найти IP или сервер', 'Find an IP or server')}
        />
      )}
      {shown.length > 0 && (
        <ListSection
          header={tr(`Адресов: ${allIps.length}`, `Addresses: ${allIps.length}`)}
          footer={tr('Нажмите на сервер, чтобы открыть его.', 'Tap a server to open it.')}>
          {shown.map((r) => (
            <ListRow
              key={r.server.id}
              icon={{ ios: 'network', android: 'lan', web: 'lan' }}
              iconColor={r.error ? theme.danger : '#0A84FF'}
              title={r.server.name}
              subtitle={
                r.error ?? (r.data?.length ? r.data.join('  ') : tr('нет адресов', 'no addresses'))
              }
              chevron
              onPress={() => open(r.server)}
            />
          ))}
        </ListSection>
      )}
      {allIps.length > 0 && (
        <Button
          title={tr('Скопировать все адреса', 'Copy all addresses')}
          variant="secondary"
          onPress={() =>
            Clipboard.setStringAsync(
              rows.map((r) => `${r.server.name}\t${(r.data ?? []).join(' ')}`).join('\n'),
            )
          }
        />
      )}
    </>
  );
}

type DomainRow = { domain: string; on: string[]; points: string[]; ips: string[]; failed: boolean };

function DomainsTab({ servers }: { servers: Server[] }) {
  const theme = useTheme();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<DomainRow[]>([]);
  const [progress, setProgress] = useState('');
  const byId = new Map(servers.map((s) => [s.id, s]));
  const nameOf = (ids: string[]) => ids.map((id) => byId.get(id)?.name ?? '?').join(', ');

  const scan = async () => {
    setBusy(true);
    setRows([]);
    const ipsBy = new Map<string, string[]>();
    const sitesBy = new Map<string, FoundSite[]>();
    let done = 0;
    setProgress(tr('Читаю конфиги веб-серверов…', 'Reading web server configs…'));
    await forEachServer(
      servers,
      async (s) => {
        const [ips, sites] = await Promise.all([fetchIps(s), fetchSites(s).catch(() => [])]);
        return { ips, sites };
      },
      (r) => {
        done++;
        setProgress(
          tr(`Серверы: ${done} из ${servers.length}`, `Servers: ${done} of ${servers.length}`),
        );
        if (r.data) {
          ipsBy.set(r.server.id, r.data.ips);
          sitesBy.set(r.server.id, r.data.sites);
        }
      },
    );
    const typed = text
      .split(/[\s,;]+/)
      .map((d) =>
        d
          .trim()
          .toLowerCase()
          .replace(/^https?:\/\//, '')
          .replace(/\/.*$/, ''),
      )
      .filter((d) => /\./.test(d));
    const onServer = new Map<string, string[]>();
    for (const [id, sites] of sitesBy)
      for (const s of sites) {
        const h = s.host.toLowerCase();
        if (h.startsWith('*')) continue;
        onServer.set(h, [...new Set([...(onServer.get(h) ?? []), id])]);
      }
    const domains = [...new Set([...typed, ...onServer.keys()])].sort();
    const out: DomainRow[] = [];
    let n = 0;
    for (let i = 0; i < domains.length; i += 8) {
      const chunk = domains.slice(i, i + 8);
      const res = await Promise.all(chunk.map((d) => whereDomainPoints(d, ipsBy)));
      chunk.forEach((d, j) =>
        out.push({
          domain: d,
          on: onServer.get(d) ?? [],
          points: res[j].servers,
          ips: res[j].ips,
          failed: res[j].failed,
        }),
      );
      n += chunk.length;
      setProgress(tr(`DNS: ${n} из ${domains.length}`, `DNS: ${n} of ${domains.length}`));
      setRows([...out]);
    }
    setProgress('');
    setBusy(false);
  };

  const status = (r: DomainRow) => {
    if (r.failed) return { color: theme.textSecondary, text: tr('DNS не ответил', 'DNS failed') };
    if (!r.ips.length)
      return { color: theme.danger, text: tr('нет A/AAAA-записей', 'no A/AAAA records') };
    if (!r.points.length)
      return {
        color: theme.warning,
        text: tr(`→ ${r.ips.join(', ')} (не наш сервер)`, `→ ${r.ips.join(', ')} (not ours)`),
      };
    if (r.on.length && !r.on.some((id) => r.points.includes(id)))
      return {
        color: theme.warning,
        text: tr(
          `DNS → ${nameOf(r.points)}, а сайт на ${nameOf(r.on)}`,
          `DNS → ${nameOf(r.points)}, site on ${nameOf(r.on)}`,
        ),
      };
    return { color: theme.success, text: `→ ${nameOf(r.points)}` };
  };

  return (
    <>
      <ThemedText style={{ color: theme.textSecondary }}>
        {tr(
          'Находит домены в конфигах nginx, Apache, Caddy на выбранных серверах и проверяет, куда они указывают по DNS. Можно добавить свои домены списком.',
          'Finds domains in nginx, Apache and Caddy configs on the chosen servers and checks where their DNS points. You can add your own domains as a list.',
        )}
      </ThemedText>
      <Input
        multiline
        value={text}
        onChangeText={setText}
        placeholder={'example.com\nshop.example.org'}
        style={styles.multi}
        textAlignVertical="top"
      />
      <Button
        title={tr('Проверить домены', 'Check domains')}
        loading={busy}
        disabled={busy || !servers.length}
        onPress={scan}
      />
      {!!progress && <ThemedText style={{ color: theme.textSecondary }}>{progress}</ThemedText>}
      {rows.length > 0 && (
        <ListSection header={tr(`Доменов: ${rows.length}`, `Domains: ${rows.length}`)}>
          {rows.map((r) => {
            const st = status(r);
            const target = byId.get(r.on[0] ?? r.points[0] ?? '');
            return (
              <ListRow
                key={r.domain}
                icon={{ ios: 'globe', android: 'language', web: 'language' }}
                iconColor={st.color}
                title={r.domain}
                subtitle={[
                  st.text,
                  r.on.length ? tr(`конфиг: ${nameOf(r.on)}`, `config: ${nameOf(r.on)}`) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                chevron={!!target}
                onPress={target ? () => router.push(`/server/${target.id}/domains`) : undefined}
              />
            );
          })}
        </ListSection>
      )}
    </>
  );
}

function ServicesTab({ servers }: { servers: Server[] }) {
  const theme = useTheme();
  const [kind, setKind] = useState<ServiceKind>('nginx');
  const { rows, busy, run } = useFleetRun<ServiceResult>();

  const go = async (action: ServiceAction) => {
    const label = SERVICE_KINDS.find((k) => k.kind === kind)!.label;
    if (
      action !== 'status' &&
      !(await confirmAction(
        tr(`${actionLabel(action)} ${label}?`, `${actionLabel(action)} ${label}?`),
        tr(
          `На ${servers.length} серверах. Перед перезапуском nginx и Apache проверяется конфиг: при ошибке сервер пропускается.`,
          `On ${servers.length} servers. nginx and Apache configs are tested first; a server with an error is skipped.`,
        ),
        actionLabel(action),
      ))
    )
      return;
    const got = await run(servers, async (s) => {
      const r = await runShell(s, serviceCommand(kind, action), { root: true });
      return parseServiceOutput(r.stdout);
    });
    if (action !== 'status')
      for (const r of got)
        logAction(r.server, `${actionLabel(action)}: ${label}`, {
          ok: r.data?.kind === 'ok',
          error: r.error ?? (r.data?.kind === 'testfail' ? r.data.output.slice(0, 200) : undefined),
        });
  };

  const describe = (r: PerServer<ServiceResult>) => {
    if (r.error) return { color: theme.danger, text: r.error };
    const d = r.data!;
    if (d.kind === 'none')
      return { color: theme.textSecondary, text: tr('не установлено', 'not installed') };
    if (d.kind === 'nosystemd')
      return { color: theme.textSecondary, text: tr('нет systemd', 'no systemd') };
    if (d.kind === 'testfail')
      return {
        color: theme.danger,
        text: tr(`ошибка в конфиге: ${d.output}`, `config error: ${d.output}`),
      };
    const bad = d.units.filter((u) => u.state !== 'active');
    return {
      color: bad.length ? theme.warning : theme.success,
      text: d.units
        .map(
          (u) =>
            `${u.unit.replace(/\.service$/, '')}: ${u.state}${u.message ? ` (${u.message})` : ''}`,
        )
        .join(', '),
    };
  };

  return (
    <>
      <View style={styles.chips}>
        {SERVICE_KINDS.map((k) => (
          <Chip
            key={k.kind}
            label={k.label}
            active={kind === k.kind}
            onPress={() => setKind(k.kind)}
          />
        ))}
      </View>
      <View style={styles.actions}>
        {(['status', 'reload', 'restart', 'start', 'stop'] as ServiceAction[]).map((a) => (
          <View key={a} style={styles.action}>
            <Button
              title={actionLabel(a)}
              variant={a === 'stop' ? 'danger' : a === 'status' ? 'primary' : 'secondary'}
              disabled={busy || !servers.length}
              onPress={() => go(a)}
            />
          </View>
        ))}
      </View>
      {busy && <ActivityIndicator />}
      {rows.length > 0 && (
        <ListSection>
          {rows.map((r) => {
            const d = describe(r);
            return (
              <ListRow
                key={r.server.id}
                icon={{ ios: 'gearshape.2.fill', android: 'settings', web: 'settings' }}
                iconColor={d.color}
                title={r.server.name}
                subtitle={d.text}
                chevron
                onPress={() => router.push(`/server/${r.server.id}/services`)}
              />
            );
          })}
        </ListSection>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  content: {
    padding: Spacing.three,
    gap: Spacing.three,
    paddingBottom: 60,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: Spacing.two },
  action: { flexGrow: 1, minWidth: 100 },
  multi: { minHeight: 80, fontSize: 13 },
});
