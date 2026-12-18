import * as Clipboard from 'expo-clipboard';
import { router } from 'expo-router';
import { useMemo, useState } from 'react';
import { SymbolView, type SymbolViewProps } from 'expo-symbols';
import {
  ActivityIndicator,
  Alert,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, Input } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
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
import { agentStatus, installAgent, runShell } from '@/lib/agent';
import { withActivity } from '@/lib/live-activity';
import { getSettings } from '@/lib/settings';
import { runOn, useSnippets, type RunResult } from '@/lib/snippets';
import { upgradeMany, type BulkResult } from '@/lib/updates';
import { logAction } from '@/lib/action-log';
import { groupColor, groupNames, useGroupsState } from '@/lib/groups';
import { pl, tr } from '@/lib/i18n';
import { ordered, useServers, type Server } from '@/lib/servers';
import type { FoundSite } from '@/lib/site-discovery';

type Tab = 'command' | 'updates' | 'agent' | 'ips' | 'domains' | 'services';
type Scope = { kind: 'all' } | { kind: 'group'; name: string } | { kind: 'pick' };

const check = { ios: 'checkmark', android: 'check', web: 'check' } as const;

/**
 * Operations over many servers at once: pick the servers (all, a group, or by hand),
 * pick what to do, see the result per server.
 */
export default function FleetScreen() {
  const inset = useHeaderInset();
  const theme = useTheme();
  const { servers: all } = useServers();
  const groups = useGroupsState();
  const real = useMemo(() => ordered(all).filter((s) => s.host !== 'demo'), [all]);
  const names = groupNames(real, groups).filter((g) => real.some((s) => s.group === g));
  const [scope, setScope] = useState<Scope>({ kind: 'all' });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [picking, setPicking] = useState(false);
  const [tab, setTab] = useState<Tab | null>(null);

  const servers =
    scope.kind === 'all'
      ? real
      : scope.kind === 'group'
        ? real.filter((s) => s.group === scope.name)
        : real.filter((s) => picked.has(s.id));
  const scopeKey = servers.map((s) => s.id).join(',');
  const tick = (on: boolean) =>
    on ? (
      <SymbolView name={check} size={16} weight="semibold" tintColor={theme.accent} />
    ) : undefined;

  const actions: {
    id: Tab;
    title: string;
    subtitle: string;
    icon: SymbolViewProps['name'];
    color: string;
  }[] = [
    {
      id: 'command',
      title: tr('Выполнить команду', 'Run a command'),
      subtitle: tr(
        'Своя команда или сохранённая из «Команд»',
        'Your own or a saved one from Commands',
      ),
      icon: { ios: 'terminal.fill', android: 'terminal', web: 'terminal' },
      color: '#34C759',
    },
    {
      id: 'updates',
      title: tr('Обновить пакеты', 'Update packages'),
      subtitle: tr('Безопасности или все, без перезагрузки', 'Security or all, no reboot'),
      icon: { ios: 'arrow.down.circle.fill', android: 'system_update', web: 'system_update' },
      color: '#FF2D55',
    },
    {
      id: 'agent',
      title: tr('Агент smagent', 'smagent agent'),
      subtitle: tr('Установить или обновить на всех выбранных', 'Install or update on all chosen'),
      icon: { ios: 'cpu', android: 'memory', web: 'memory' },
      color: '#8E8E93',
    },
    {
      id: 'ips',
      title: tr('IP-адреса', 'IP addresses'),
      subtitle: tr(
        'Все адреса выбранных серверов, поиск по IP',
        'Every address of the servers, search by IP',
      ),
      icon: { ios: 'network', android: 'lan', web: 'lan' },
      color: '#0A84FF',
    },
    {
      id: 'domains',
      title: tr('Домены и DNS', 'Domains and DNS'),
      subtitle: tr(
        'Сайты из конфигов и куда указывает их DNS',
        'Sites from the configs and where their DNS points',
      ),
      icon: { ios: 'globe', android: 'language', web: 'language' },
      color: '#30B0C7',
    },
    {
      id: 'services',
      title: tr('Службы', 'Services'),
      subtitle: tr(
        'Nginx, Apache, PHP-FPM, базы: статус и перезапуск',
        'Nginx, Apache, PHP-FPM, databases: status and restart',
      ),
      icon: { ios: 'gearshape.2.fill', android: 'settings', web: 'settings' },
      color: '#FF9500',
    },
  ];

  return (
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={[styles.content, inset.padTop ? { paddingTop: inset.padTop } : null]}
      {...inset.scrollProps}
      keyboardShouldPersistTaps="handled">
      <ListSection header={tr('1. Серверы', '1. Servers')}>
        <ListRow
          icon={{ ios: 'square.stack.3d.up.fill', android: 'layers', web: 'layers' }}
          iconColor="#5856D6"
          title={tr('Все серверы', 'All servers')}
          subtitle={`${real.length}`}
          right={tick(scope.kind === 'all')}
          onPress={() => setScope({ kind: 'all' })}
        />
        {names.map((g) => (
          <ListRow
            key={g}
            icon={{ ios: 'folder.fill', android: 'folder', web: 'folder' }}
            iconColor={groupColor(g, groups)}
            title={g}
            subtitle={`${real.filter((s) => s.group === g).length}`}
            right={tick(scope.kind === 'group' && scope.name === g)}
            onPress={() => setScope({ kind: 'group', name: g })}
          />
        ))}
        <ListRow
          icon={{ ios: 'checklist', android: 'checklist', web: 'checklist' }}
          iconColor="#34C759"
          title={tr('Выбрать вручную', 'Choose by hand')}
          subtitle={
            scope.kind === 'pick'
              ? tr(`Выбрано: ${picked.size}`, `Chosen: ${picked.size}`)
              : undefined
          }
          right={tick(scope.kind === 'pick')}
          chevron
          onPress={() => setPicking(true)}
        />
      </ListSection>

      <ListSection header={tr('2. Что сделать', '2. What to do')}>
        {actions.map((a) => (
          <ListRow
            key={a.id}
            icon={a.icon}
            iconColor={a.color}
            title={a.title}
            subtitle={a.subtitle}
            right={tick(tab === a.id)}
            onPress={() => setTab(a.id)}
          />
        ))}
      </ListSection>

      {tab && (
        <View style={styles.panel}>
          <ThemedText style={[styles.step, { color: theme.textSecondary }]}>
            {tr(
              `3. ${actions.find((a) => a.id === tab)!.title} · ${servers.length} ${pl(servers.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
              `3. ${actions.find((a) => a.id === tab)!.title} · ${servers.length} ${pl(servers.length, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
            )}
          </ThemedText>
          {!servers.length ? (
            <ThemedText style={{ color: theme.textSecondary }}>
              {tr('Выберите хотя бы один сервер.', 'Choose at least one server.')}
            </ThemedText>
          ) : tab === 'command' ? (
            <CommandTab key={scopeKey} servers={servers} />
          ) : tab === 'updates' ? (
            <UpdatesTab key={scopeKey} servers={servers} />
          ) : tab === 'agent' ? (
            <AgentTab key={scopeKey} servers={servers} />
          ) : tab === 'ips' ? (
            <IpsTab key={scopeKey} servers={servers} />
          ) : tab === 'domains' ? (
            <DomainsTab key={scopeKey} servers={servers} />
          ) : (
            <ServicesTab key={scopeKey} servers={servers} />
          )}
        </View>
      )}

      <ServerPicker
        visible={picking}
        servers={real}
        picked={picked}
        onClose={(next) => {
          setPicking(false);
          if (next) {
            setPicked(next);
            setScope({ kind: 'pick' });
          }
        }}
      />
    </ScrollView>
  );
}

/** Sheet with every server and a checkbox each. */
function ServerPicker({
  visible,
  servers,
  picked,
  onClose,
}: {
  visible: boolean;
  servers: Server[];
  picked: Set<string>;
  onClose: (next: Set<string> | null) => void;
}) {
  const theme = useTheme();
  const [sel, setSel] = useState<Set<string>>(picked);
  const [q, setQ] = useState('');
  const query = q.trim().toLowerCase();
  const shown = query
    ? servers.filter((s) =>
        `${s.name} ${s.host} ${s.group ?? ''} ${(s.tags ?? []).join(' ')}`
          .toLowerCase()
          .includes(query),
      )
    : servers;
  const toggle = (id: string) =>
    setSel((cur) => {
      const n = new Set(cur);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  const allShown = shown.length > 0 && shown.every((s) => sel.has(s.id));
  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={ALL_ORIENTATIONS}
      onShow={() => setSel(new Set(picked))}
      onRequestClose={() => onClose(null)}>
      <View style={[styles.sheet, { backgroundColor: theme.background }]}>
        <View style={styles.sheetBar}>
          <Pressable onPress={() => onClose(null)} hitSlop={10}>
            <ThemedText style={{ color: theme.accent }}>{tr('Отмена', 'Cancel')}</ThemedText>
          </Pressable>
          <ThemedText style={styles.sheetTitle}>
            {tr(`Выбрано: ${sel.size}`, `Chosen: ${sel.size}`)}
          </ThemedText>
          <Pressable onPress={() => onClose(sel)} hitSlop={10}>
            <ThemedText style={{ color: theme.accent, fontWeight: '600' }}>
              {tr('Готово', 'Done')}
            </ThemedText>
          </Pressable>
        </View>
        <ScrollView contentContainerStyle={styles.sheetContent} keyboardShouldPersistTaps="handled">
          <Input value={q} onChangeText={setQ} placeholder={tr('Поиск', 'Search')} />
          <ListSection
            headerRight={
              <Pressable
                hitSlop={8}
                onPress={() =>
                  setSel((cur) => {
                    const n = new Set(cur);
                    shown.forEach((s) => (allShown ? n.delete(s.id) : n.add(s.id)));
                    return n;
                  })
                }>
                <ThemedText style={{ color: theme.accent, fontSize: 13 }}>
                  {allShown ? tr('Снять все', 'Clear all') : tr('Выбрать все', 'Select all')}
                </ThemedText>
              </Pressable>
            }
            header={tr('Серверы', 'Servers')}>
            {shown.map((s) => (
              <ListRow
                key={s.id}
                icon={
                  sel.has(s.id)
                    ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
                    : {
                        ios: 'circle',
                        android: 'radio_button_unchecked',
                        web: 'radio_button_unchecked',
                      }
                }
                iconColor={sel.has(s.id) ? theme.accent : theme.textSecondary}
                title={s.name}
                subtitle={[s.group, s.host].filter(Boolean).join(' · ')}
                onPress={() => toggle(s.id)}
              />
            ))}
          </ListSection>
        </ScrollView>
      </View>
    </Modal>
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

const okIcon = {
  ios: 'checkmark.circle.fill',
  android: 'check_circle',
  web: 'check_circle',
} as const;
const failIcon = { ios: 'xmark.octagon.fill', android: 'error', web: 'error' } as const;

function CommandTab({ servers }: { servers: Server[] }) {
  const theme = useTheme();
  const snippets = useSnippets() ?? [];
  const [command, setCommand] = useState('');
  const [root, setRoot] = useState(false);
  const { rows, busy, run } = useFleetRun<RunResult>();
  const go = async () => {
    const cmd = command.trim();
    if (!cmd) return;
    if (
      !(await confirmAction(
        tr('Выполнить команду?', 'Run the command?'),
        tr(
          `На ${servers.length} серверах${root ? ' от root' : ''}:\n${cmd}`,
          `On ${servers.length} servers${root ? ' as root' : ''}:\n${cmd}`,
        ),
        tr('Выполнить', 'Run'),
      ))
    )
      return;
    await run(servers, (s) => runOn(s, { name: '', command: cmd, root }));
  };
  return (
    <>
      {snippets.length > 0 && (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          contentContainerStyle={styles.chips}>
          {snippets.map((sn) => (
            <Chip
              key={sn.id}
              label={sn.name}
              active={command === sn.command}
              onPress={() => {
                setCommand(sn.command);
                setRoot(!!sn.root);
              }}
            />
          ))}
        </ScrollView>
      )}
      <Input
        multiline
        value={command}
        onChangeText={setCommand}
        placeholder="uptime && df -h /"
        style={[styles.multi, styles.mono]}
        textAlignVertical="top"
      />
      <View style={styles.switchRow}>
        <ThemedText style={styles.flex}>{tr('От root (sudo)', 'As root (sudo)')}</ThemedText>
        <Switch value={root} onValueChange={setRoot} />
      </View>
      <Button
        title={tr('Выполнить', 'Run')}
        loading={busy}
        disabled={busy || !command.trim()}
        onPress={go}
      />
      {rows.length > 0 && (
        <ListSection
          header={tr(
            `Готово: ${rows.length} из ${servers.length}`,
            `Done: ${rows.length} of ${servers.length}`,
          )}
          footer={tr('Нажмите, чтобы увидеть весь вывод.', 'Tap to see the full output.')}>
          {rows.map((r) => {
            const ok = r.data?.status === 'ok';
            const out = r.error ?? r.data?.output ?? '';
            return (
              <ListRow
                key={r.server.id}
                icon={ok ? okIcon : failIcon}
                iconColor={ok ? theme.success : theme.danger}
                title={r.server.name}
                subtitle={out.trim().split('\n').slice(-2).join(' ⏎ ') || tr('(пусто)', '(empty)')}
                onPress={() =>
                  Alert.alert(r.server.name, out.slice(-3000) || tr('(пусто)', '(empty)'))
                }
              />
            );
          })}
        </ListSection>
      )}
    </>
  );
}

function UpdatesTab({ servers }: { servers: Server[] }) {
  const theme = useTheme();
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState('');
  const [results, setResults] = useState<BulkResult[]>([]);
  const go = async (kind: 'upgrade-security' | 'upgrade-all') => {
    const safe = getSettings().safeUpdates;
    if (
      !(await confirmAction(
        kind === 'upgrade-all'
          ? tr('Обновить все пакеты?', 'Update all packages?')
          : tr('Установить обновления безопасности?', 'Install security updates?'),
        tr(
          `На ${servers.length} серверах, по 3 одновременно. ${safe ? 'Безопасный режим: копия /etc и проверка входа по SSH после.' : 'Безопасный режим выключен.'} Серверы не перезагружаются.`,
          `On ${servers.length} servers, 3 at a time. ${safe ? 'Safe mode: /etc backup and an SSH login check afterwards.' : 'Safe mode is off.'} Servers won't be rebooted.`,
        ),
        tr('Обновить', 'Update'),
      ))
    )
      return;
    setBusy(true);
    setResults([]);
    const n = servers.length;
    const res = await withActivity(
      'fleet-upgrade',
      {
        title: tr('Обновление пакетов', 'Package update'),
        server: `${n} ${pl(n, 'сервер', 'сервера', 'серверов', 'server', 'servers')}`,
        progress: 0,
      },
      (p) =>
        upgradeMany(servers, kind, {
          safe,
          onProgress: (done, total) => {
            setProgress(tr(`${done} из ${total}`, `${done} of ${total}`));
            p(tr(`${done} из ${total}`, `${done} of ${total}`), done / total);
          },
        }),
    ).catch(() => [] as BulkResult[]);
    setResults(res);
    setProgress('');
    setBusy(false);
  };
  const color = (st: BulkResult['state']) =>
    st === 'ok'
      ? theme.success
      : st === 'error'
        ? theme.danger
        : st === 'running'
          ? theme.accent
          : theme.textSecondary;
  return (
    <>
      <Button
        title={tr('Обновления безопасности', 'Security updates')}
        loading={busy}
        disabled={busy}
        onPress={() => go('upgrade-security')}
      />
      <Button
        title={tr('Все обновления', 'All updates')}
        variant="secondary"
        disabled={busy}
        onPress={() => go('upgrade-all')}
      />
      {!!progress && <ThemedText style={{ color: theme.textSecondary }}>{progress}</ThemedText>}
      {results.length > 0 && (
        <ListSection>
          {results.map((r) => (
            <ListRow
              key={r.server.id}
              icon={r.state === 'error' ? failIcon : okIcon}
              iconColor={color(r.state)}
              title={r.server.name}
              subtitle={`${r.message}${r.reboot ? tr(' · нужна перезагрузка', ' · reboot needed') : ''}`}
              chevron
              onPress={() => router.push(`/server/${r.server.id}/updates`)}
            />
          ))}
        </ListSection>
      )}
    </>
  );
}

function AgentTab({ servers }: { servers: Server[] }) {
  const theme = useTheme();
  const { rows, busy, run } = useFleetRun<string>();
  const go = async () => {
    if (
      !(await confirmAction(
        tr('Установить агент?', 'Install the agent?'),
        tr(
          `smagent с GitHub на ${servers.length} серверов (где он есть — обновится). Нужен root или sudo.`,
          `smagent from GitHub on ${servers.length} servers (updated where present). Needs root or sudo.`,
        ),
        tr('Установить', 'Install'),
      ))
    )
      return;
    await run(servers, async (s) => {
      await installAgent(s);
      const st = await agentStatus(s);
      return st.installed ? st.version : '';
    });
  };
  return (
    <>
      <ThemedText style={{ color: theme.textSecondary }}>
        {tr(
          'Агент нужен для алертов, push-уведомлений и большинства инструментов.',
          'The agent powers alerts, push notifications and most tools.',
        )}
      </ThemedText>
      <Button
        title={tr('Установить / обновить', 'Install / update')}
        loading={busy}
        disabled={busy}
        onPress={go}
      />
      {rows.length > 0 && (
        <ListSection
          header={tr(
            `Готово: ${rows.length} из ${servers.length}`,
            `Done: ${rows.length} of ${servers.length}`,
          )}>
          {rows.map((r) => (
            <ListRow
              key={r.server.id}
              icon={r.error ? failIcon : okIcon}
              iconColor={r.error ? theme.danger : theme.success}
              title={r.server.name}
              subtitle={r.error ?? (r.data ? tr(`версия ${r.data}`, `version ${r.data}`) : '')}
              chevron
              onPress={() => open(r.server)}
            />
          ))}
        </ListSection>
      )}
    </>
  );
}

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
          'Домены берутся из конфигов nginx, Apache и Caddy. Можно добавить свои — по одному в строке.',
          'Domains come from nginx, Apache and Caddy configs. Add your own, one per line.',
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

const ACTIONS: {
  a: ServiceAction;
  icon: SymbolViewProps['name'];
  color: string;
  hint: () => string;
}[] = [
  {
    a: 'reload',
    icon: { ios: 'arrow.triangle.2.circlepath', android: 'sync', web: 'sync' },
    color: '#0A84FF',
    hint: () => tr('Применить конфиг без остановки', 'Apply the config without stopping'),
  },
  {
    a: 'restart',
    icon: { ios: 'arrow.clockwise', android: 'restart_alt', web: 'restart_alt' },
    color: '#FF9500',
    hint: () => tr('Остановить и запустить заново', 'Stop and start again'),
  },
  {
    a: 'start',
    icon: { ios: 'play.fill', android: 'play_arrow', web: 'play_arrow' },
    color: '#34C759',
    hint: () => tr('Там, где служба остановлена', 'Where the service is stopped'),
  },
  {
    a: 'stop',
    icon: { ios: 'stop.fill', android: 'stop', web: 'stop' },
    color: '#FF3B30',
    hint: () =>
      tr('Сайты на этих серверах перестанут работать', 'Sites on these servers will stop'),
  },
];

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
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        contentContainerStyle={styles.chips}>
        {SERVICE_KINDS.map((k) => (
          <Chip
            key={k.kind}
            label={k.label}
            active={kind === k.kind}
            onPress={() => setKind(k.kind)}
          />
        ))}
      </ScrollView>
      <Button
        title={tr('Проверить статус', 'Check status')}
        loading={busy}
        disabled={busy}
        onPress={() => go('status')}
      />
      <ListSection header={tr('Действие на всех выбранных', 'Action on all chosen')}>
        {ACTIONS.map((x) => (
          <ListRow
            key={x.a}
            icon={x.icon}
            iconColor={x.a === 'stop' ? theme.danger : x.color}
            title={actionLabel(x.a)}
            titleColor={x.a === 'stop' ? theme.danger : undefined}
            subtitle={x.hint()}
            onPress={busy ? undefined : () => go(x.a)}
          />
        ))}
      </ListSection>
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
  chips: { flexDirection: 'row', gap: Spacing.two },
  multi: { minHeight: 80, fontSize: 13 },
  panel: { gap: Spacing.three },
  mono: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }) },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: Spacing.two },
  flex: { flex: 1 },
  step: { fontSize: 13, fontWeight: '600', textTransform: 'uppercase', marginLeft: 16 },
  sheet: { flex: 1 },
  sheetBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  sheetTitle: { fontWeight: '600' },
  sheetContent: {
    padding: Spacing.three,
    gap: Spacing.three,
    paddingBottom: 40,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
});
