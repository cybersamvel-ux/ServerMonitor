import { router, Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Chip, confirmAction, ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { showSheet } from '@/lib/action-sheet';
import { tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import {
  clusterServers,
  installK3s,
  uninstallK3s,
  k3sJoinInfo,
  kubeSelection,
  NoClusterError,
  NoKubeError,
  overviewCommand,
  parseOverview,
  setKubeSelection,
  STATUS_COLOR,
} from '@/lib/k8s';
import { runShell } from '@/lib/agent';
import { getServer, updateServer, useServers } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

/** Kubernetes on this server: cluster, nodes, and the way to everything else. */
export default function KubeScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const { servers } = useServers();
  const [sel, setSel] = useState(() => kubeSelection(id));
  const ctx = sel.context;
  const q = useShellQuery(id, overviewCommand(ctx), (r) => parseOverview(r.stdout, ctx), {
    root: true,
  });
  const [job, setJob] = useState<JobProgress | null>(null);
  const [busy, setBusy] = useBusyState<string | null>(null);

  // Back from a sub-screen: the namespace may have changed there.
  const seen = useRef(false);
  const { refresh } = q;
  useFocusEffect(
    useCallback(() => {
      setSel(kubeSelection(id));
      if (seen.current) refresh();
      seen.current = true;
    }, [id, refresh]),
  );

  const noCluster = q.error instanceof NoClusterError;
  const ov = q.data;
  const nsTitle = sel.ns ?? tr('все пространства', 'all namespaces');

  const pickNs = () => {
    if (!ov) return;
    showSheet(tr('Пространство имён', 'Namespace'), undefined, [
      {
        text: tr('Все пространства', 'All namespaces'),
        run: () => setSel(setKubeSelection(id, { ns: null })),
      },
      ...ov.namespaces.map((n) => ({
        text: n === sel.ns ? `✓ ${n}` : n,
        run: () => setSel(setKubeSelection(id, { ns: n })),
      })),
    ]);
  };

  const k3s = useShellQuery(
    id,
    'if [ -x /usr/local/bin/k3s-uninstall.sh ]; then echo server; U=k3s; elif [ -x /usr/local/bin/k3s-agent-uninstall.sh ]; then echo agent; U=k3s-agent; fi; [ -n "$U" ] && { systemctl is-active "$U" 2>/dev/null || rc-service "$U" status >/dev/null 2>&1 && echo active; }',
    (r) => {
      const [kind, state] = r.stdout.trim().split('\n');
      return kind === 'server' || kind === 'agent'
        ? { kind: kind as 'server' | 'agent', active: /^active/m.test(state ?? '') }
        : null;
    },
    { root: true },
  );
  const k3sKind = k3s.data?.kind;
  /** A k3s agent: no kubeconfig here, the cluster is managed on its server. */
  const agentOnly = k3sKind === 'agent' && !!q.error;
  const noKube = q.error instanceof NoKubeError && !agentOnly;
  const k3sDown = !!k3s.data && !k3s.data.active && !!q.error && !agentOnly;

  const run = async (
    key: string,
    title: string,
    fn: (p: (j: JobProgress) => void) => Promise<unknown>,
  ) => {
    setBusy(key);
    setJob(null);
    try {
      await fn(setJob);
      notify(title, tr('Готово', 'Done'));
      q.refresh();
    } catch (e) {
      notify(title, e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  };

  const removeK3s = async () => {
    const s = getServer(id);
    if (!s || !k3sKind) return;
    const server = k3sKind === 'server';
    if (
      !(await confirmAction(
        server
          ? tr('Удалить k3s-сервер?', 'Remove the k3s server?')
          : tr('Удалить k3s-agent?', 'Remove k3s-agent?'),
        server
          ? tr(
              'Кластер будет уничтожен: все поды, сервисы, секреты, тома в /var/lib/rancher и данные etcd удалятся безвозвратно. Ноды-агенты потеряют связь.',
              'The cluster is destroyed: all pods, services, secrets, volumes in /var/lib/rancher and the etcd data are deleted for good. Agent nodes lose their server.',
            )
          : tr(
              'Этот сервер выйдет из кластера, его поды переедут на другие ноды. Из списка нод кластера его потом уберите на k3s-сервере.',
              'This server leaves the cluster and its pods move to other nodes. Remove it from the node list on the k3s server afterwards.',
            ),
        tr('Удалить', 'Remove'),
      ))
    )
      return;
    await run('rm-k3s', tr('Удаление k3s', 'Remove k3s'), async (p) => {
      await uninstallK3s(s, p);
      k3s.refresh();
    });
  };

  const install = async () => {
    const s = getServer(id);
    if (!s) return;
    // Built-in Traefik takes 80/443 through a LoadBalancer: with a web server already there
    // it never starts. Offer k3s without it.
    let busyBy = '';
    try {
      const r = await runShell(
        s,
        `(ss -ltnpH 2>/dev/null || netstat -ltnp 2>/dev/null) | awk '$4 ~ /[:.](80|443)$/' | grep -o 'users:(("[^"]*' | cut -d'"' -f2 | sort -u | tr '\\n' ' '; (ss -ltnH 2>/dev/null || netstat -ltn 2>/dev/null) | awk '$4 ~ /[:.](80|443)$/' | head -n 1 | grep -q . && echo __BUSY__`,
        { root: true },
      );
      if (r.stdout.includes('__BUSY__'))
        busyBy =
          r.stdout.replace('__BUSY__', '').trim() || tr('другая программа', 'another program');
    } catch {
      /* the installer will tell */
    }
    const go = (noTraefik: boolean) =>
      run('install', tr('Установка k3s', 'Install k3s'), (p) => installK3s(s, { noTraefik }, p));
    if (busyBy) {
      showSheet(
        tr('Порты 80/443 заняты', 'Ports 80/443 are taken'),
        tr(
          `Их держит ${busyBy}. Встроенный в k3s Traefik на них не запустится. Можно поставить k3s без него — сайты продолжат работать, а сервисы кластера откроете через NodePort или свой веб-сервер.`,
          `${busyBy} holds them. k3s’s built-in Traefik can’t start there. Install k3s without it: your sites keep working, and cluster services are reachable via NodePort or your web server.`,
        ),
        [
          {
            text: tr('Установить без Traefik', 'Install without Traefik'),
            run: () => void go(true),
          },
          {
            text: tr('Всё равно с Traefik', 'With Traefik anyway'),
            destructive: true,
            run: () => void go(false),
          },
        ],
      );
      return;
    }
    if (
      !(await confirmAction(
        tr('Установить k3s?', 'Install k3s?'),
        tr(
          'k3s — лёгкий Kubernetes в одном сервисе. Скрипт с get.k3s.io поставит его, займёт порты 6443, 10250, а также 80 и 443 (встроенный Traefik для Ingress).',
          'k3s is a lightweight Kubernetes in one service. The get.k3s.io script installs it and takes ports 6443, 10250, plus 80 and 443 (built-in Traefik for Ingress).',
        ),
        tr('Установить', 'Install'),
        false,
      ))
    )
      return;
    await go(false);
  };

  const startK3s = () => {
    const s = getServer(id);
    if (!s || !k3sKind) return;
    const unit = k3sKind === 'server' ? 'k3s' : 'k3s-agent';
    void run('start', tr('Запуск k3s', 'Start k3s'), async () => {
      const r = await runShell(
        s,
        `(systemctl restart ${unit} || rc-service ${unit} restart) 2>&1 | tail -n 3; for i in $(seq 1 20); do (systemctl is-active ${unit} 2>/dev/null || rc-service ${unit} status 2>/dev/null) | grep -qE '^active|started' && break; sleep 2; done; (systemctl is-active ${unit} 2>/dev/null || rc-service ${unit} status 2>/dev/null) | grep -qE '^active|started' && echo __UP__ || journalctl -u ${unit} -n 6 --no-pager 2>/dev/null`,
        { root: true },
      );
      if (!r.stdout.includes('__UP__'))
        throw new Error(r.stdout.trim().split('\n').slice(-6).join('\n') || unit);
      k3s.refresh();
    });
  };

  /** Join this server to a k3s cluster that runs on another app server. */
  const join = () => {
    const others = servers.filter((x) => x.id !== id && x.host !== 'demo');
    if (!others.length) {
      notify(
        tr('Нет других серверов', 'No other servers'),
        tr('Добавьте сервер с k3s.', 'Add a server that runs k3s.'),
      );
      return;
    }
    showSheet(
      tr('Где работает k3s-сервер?', 'Where does the k3s server run?'),
      tr('Этот сервер станет его рабочей нодой.', 'This server becomes its worker node.'),
      others.map((o) => ({
        text: o.name,
        run: () => {
          const s = getServer(id);
          if (!s) return;
          void run('join', tr('Присоединение к k3s', 'Join k3s'), async (p) => {
            const info = await k3sJoinInfo(o);
            if (
              !(await confirmAction(
                tr('Присоединить?', 'Join?'),
                tr(
                  `${s.name} станет нодой кластера ${o.name} (${info.url}). Порт 6443 на ${o.name} должен быть доступен отсюда.`,
                  `${s.name} becomes a node of the ${o.name} cluster (${info.url}). Port 6443 on ${o.name} must be reachable from here.`,
                ),
                tr('Присоединить', 'Join'),
                false,
              ))
            )
              throw new Error(tr('Отменено', 'Cancelled'));
            return installK3s(s, { join: info }, p);
          });
        },
      })),
    );
  };

  /** This k3s server takes another app server as a node. */
  const addNode = () => {
    const others = servers.filter((x) => x.id !== id && x.host !== 'demo');
    if (!others.length) {
      notify(
        tr('Нет других серверов', 'No other servers'),
        tr('Сначала добавьте сервер в приложение.', 'Add a server to the app first.'),
      );
      return;
    }
    showSheet(
      tr('Какой сервер добавить нодой?', 'Which server to add as a node?'),
      tr('На нём поставится k3s-agent.', 'k3s-agent will be installed there.'),
      others.map((o) => ({
        text: o.name,
        run: () => {
          const s = getServer(id);
          if (!s) return;
          void run('add', tr('Добавление ноды', 'Adding a node'), async (p) => {
            const info = await k3sJoinInfo(s);
            if (
              !(await confirmAction(
                tr(`Добавить ${o.name}?`, `Add ${o.name}?`),
                tr(
                  `На ${o.name} установится k3s-agent и подключится к ${info.url}. Порт 6443 этого сервера должен быть доступен с ${o.name}.`,
                  `k3s-agent will be installed on ${o.name} and connect to ${info.url}. Port 6443 of this server must be reachable from ${o.name}.`,
                ),
                tr('Добавить', 'Add'),
                false,
              ))
            )
              throw new Error(tr('Отменено', 'Cancelled'));
            return installK3s(o, { join: info }, p);
          });
        },
      })),
    );
  };

  const matched = ov ? clusterServers(ov.nodes, servers) : [];
  const groupTag = ov ? `k8s ${ov.context || 'cluster'}`.slice(0, 40) : '';
  const grouped = matched.length > 0 && matched.every((m) => m.server.tags?.includes(groupTag));
  const makeGroup = async () => {
    if (
      !(await confirmAction(
        tr('Сделать группу?', 'Make a group?'),
        tr(
          `Серверы ${matched.map((m) => m.server.name).join(', ')} получат группу «${groupTag}» — на главном экране их можно будет показать вместе.`,
          `Servers ${matched.map((m) => m.server.name).join(', ')} get the group "${groupTag}" so the home screen can show them together.`,
        ),
        tr('Сделать', 'Make'),
        false,
      ))
    )
      return;
    for (const m of matched)
      updateServer(m.server.id, { tags: [...new Set([...(m.server.tags ?? []), groupTag])] });
    notify(tr('Группа готова', 'Group created'), groupTag);
  };

  const readyNodes = ov?.nodes.filter((n) => n.ready).length ?? 0;

  return (
    <Screen refreshing={q.loading && !!ov} onRefresh={q.refresh}>
      <Stack.Screen
        options={{
          title: 'Kubernetes',
          headerRight: ov
            ? () => (
                <Pressable onPress={pickNs} style={styles.headerBtn} hitSlop={8}>
                  <SymbolView
                    name={{ ios: 'square.stack.3d.up', android: 'layers', web: 'layers' }}
                    size={19}
                    weight="medium"
                    tintColor={sel.ns ? theme.accent : theme.text}
                  />
                </Pressable>
              )
            : undefined,
        }}
      />

      {q.loading && !ov && !q.error && <ScreenSkeleton card={120} sections={[4]} />}

      {noKube && (
        <>
          <ListSection
            header={
              noCluster
                ? tr('Кластера нет', 'No cluster')
                : tr('Kubernetes не найден', 'Kubernetes not found')
            }
            footer={
              noCluster
                ? tr(
                    'kubectl на сервере есть, но настроенного кластера нет (нет kubeconfig в ~/.kube/config). Можно поставить k3s здесь или присоединить сервер к кластеру.',
                    'kubectl is here, but no cluster is set up (no kubeconfig in ~/.kube/config). Install k3s here or join this server to a cluster.',
                  )
                : tr(
                    'Не нашли kubectl, k3s, microk8s или rke2. Можно поставить k3s — это полноценный Kubernetes для одного сервера или небольшого кластера.',
                    'No kubectl, k3s, microk8s or rke2 here. You can install k3s: full Kubernetes for one server or a small cluster.',
                  )
            }>
            <ListRow
              icon={{ ios: 'plus.circle.fill', android: 'add_circle', web: 'add_circle' }}
              iconColor="#326CE5"
              title={tr('Установить k3s', 'Install k3s')}
              subtitle={tr('Этот сервер станет кластером', 'This server becomes a cluster')}
              onPress={busy ? undefined : install}
              right={busy === 'install' ? <ActivityIndicator /> : undefined}
            />
            <ListRow
              icon={{ ios: 'link.circle.fill', android: 'link', web: 'link' }}
              iconColor="#5856D6"
              title={tr('Присоединить к кластеру', 'Join a cluster')}
              subtitle={tr(
                'k3s-сервер — другой сервер из приложения',
                'The k3s server is another app server',
              )}
              onPress={busy ? undefined : join}
              right={busy === 'join' ? <ActivityIndicator /> : undefined}
            />
          </ListSection>
        </>
      )}
      {agentOnly && (
        <ListSection
          header={tr('Рабочая нода k3s', 'k3s worker node')}
          footer={tr(
            'Этот сервер — агент в чужом кластере: kubeconfig есть только на k3s-сервере. Поды, сервисы и Helm смотрите на сервере кластера.',
            'This server is an agent in a cluster: only the k3s server has the kubeconfig. See pods, services and Helm on the cluster’s server.',
          )}>
          <InfoRow
            label="k3s-agent"
            value={k3s.data?.active ? tr('работает', 'running') : tr('остановлен', 'stopped')}
          />
        </ListSection>
      )}
      {(k3sDown || (agentOnly && !k3s.data?.active)) && (
        <ListSection
          footer={tr(
            'Служба k3s не запущена, поэтому кластер не отвечает.',
            'The k3s service is not running, so the cluster does not answer.',
          )}>
          <ListRow
            icon={{ ios: 'play.circle.fill', android: 'play_circle', web: 'play_circle' }}
            iconColor={STATUS_COLOR.ok}
            title={tr('Запустить k3s', 'Start k3s')}
            onPress={busy ? undefined : startK3s}
            right={busy === 'start' ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      )}
      {q.error && !noKube && !agentOnly && <ErrorText error={q.error} />}

      {ov && (
        <>
          {ov.contexts.length > 1 && (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              contentContainerStyle={styles.chips}>
              {ov.contexts.map((c) => (
                <Chip
                  key={c}
                  label={c}
                  active={c === ov.context}
                  onPress={() => setSel(setKubeSelection(id, { context: c, ns: null }))}
                />
              ))}
            </ScrollView>
          )}

          <ListSection header={tr('Кластер', 'Cluster')}>
            <InfoRow label={tr('Контекст', 'Context')} value={ov.context || '—'} />
            <InfoRow label={tr('Версия', 'Version')} value={ov.server || '—'} />
            <InfoRow
              label={tr('Ноды', 'Nodes')}
              value={tr(
                `${readyNodes} из ${ov.nodes.length} готовы`,
                `${readyNodes} of ${ov.nodes.length} ready`,
              )}
            />
            <InfoRow label="kubectl" value={`${ov.binary} ${ov.client}`.trim()} />
          </ListSection>

          <ListSection
            header={tr('Ноды', 'Nodes')}
            footer={
              ov.metrics
                ? undefined
                : tr(
                    'Загрузка CPU и памяти появится, когда в кластере работает metrics-server (в k3s он есть сразу).',
                    'CPU and memory show up when metrics-server runs in the cluster (k3s has it out of the box).',
                  )
            }>
            {ov.nodes.map((n) => (
              <ListRow
                key={n.name}
                icon={{ ios: 'server.rack', android: 'dns', web: 'dns' }}
                iconColor={n.ready ? STATUS_COLOR.ok : STATUS_COLOR.bad}
                title={n.name}
                subtitle={[
                  n.ready ? 'Ready' : 'NotReady',
                  n.roles,
                  n.ip,
                  n.cpuPct !== undefined ? `CPU ${n.cpuPct}%` : '',
                  n.memPct !== undefined ? `RAM ${n.memPct}%` : '',
                ]
                  .filter(Boolean)
                  .join(' · ')}
                onPress={() => {
                  const m = matched.find((x) => x.node.name === n.name);
                  if (m && m.server.id !== id)
                    router.push({ pathname: '/server/[id]', params: { id: m.server.id } });
                }}
              />
            ))}
          </ListSection>

          <ListSection header={tr(`Ресурсы · ${nsTitle}`, `Resources · ${nsTitle}`)}>
            <NavRow
              id={id}
              path="k8s-pods"
              title={tr('Поды', 'Pods')}
              hint={tr('Статус, логи, события', 'Status, logs, events')}
              icon="pods"
            />
            <NavRow
              id={id}
              path="k8s-workloads"
              title={tr('Рабочие нагрузки', 'Workloads')}
              hint="Deployment, StatefulSet, DaemonSet"
              icon="workloads"
            />
            <NavRow
              id={id}
              path="k8s-net"
              title={tr('Сервисы и Ingress', 'Services & Ingress')}
              hint={tr('Адреса, порты, туннель', 'Addresses, ports, tunnel')}
              icon="net"
            />
            <NavRow
              id={id}
              path="k8s-config"
              title="ConfigMap / Secret"
              hint={tr('Просмотр и правка', 'View and edit')}
              icon="config"
            />
            <NavRow
              id={id}
              path="k8s-helm"
              title="Helm"
              hint={ov.helm || tr('не установлен', 'not installed')}
              icon="helm"
            />
            <NavRow
              id={id}
              path="k8s-apply"
              title={tr('Применить манифест', 'Apply a manifest')}
              hint={tr('YAML → diff → apply', 'YAML → diff → apply')}
              icon="apply"
            />
          </ListSection>

          <ListSection
            header={tr('Ноды и серверы', 'Nodes & servers')}
            footer={
              matched.length
                ? tr(
                    `Серверы из приложения в этом кластере: ${matched.map((m) => m.server.name).join(', ')}.`,
                    `App servers in this cluster: ${matched.map((m) => m.server.name).join(', ')}.`,
                  )
                : undefined
            }>
            {ov.k3sServer && (
              <ListRow
                icon={{
                  ios: 'plus.square.on.square',
                  android: 'add_to_queue',
                  web: 'add_to_queue',
                }}
                iconColor="#326CE5"
                title={tr('Добавить ноду', 'Add a node')}
                subtitle={tr(
                  'Поставить k3s-agent на другой сервер',
                  'Install k3s-agent on another server',
                )}
                onPress={busy ? undefined : addNode}
                right={busy === 'add' ? <ActivityIndicator /> : undefined}
              />
            )}
            {matched.length > 0 && (
              <ListRow
                icon={{ ios: 'rectangle.3.group', android: 'workspaces', web: 'workspaces' }}
                iconColor="#5856D6"
                title={
                  grouped
                    ? tr('Группа серверов готова', 'Server group ready')
                    : tr('Сделать группу серверов', 'Make a server group')
                }
                subtitle={groupTag}
                onPress={grouped ? undefined : makeGroup}
              />
            )}
            <ListRow
              icon={{ ios: 'bell.badge', android: 'notifications', web: 'notifications' }}
              iconColor="#FF3B30"
              title={tr('Алерты', 'Alerts')}
              subtitle={tr(
                'Под в аварии, нода NotReady, мало реплик',
                'Pod failing, node NotReady, replicas missing',
              )}
              chevron
              onPress={() => router.push({ pathname: '/server/[id]/alerts', params: { id } })}
            />
          </ListSection>
        </>
      )}

      {k3sKind && (
        <ListSection
          footer={
            k3sKind === 'server'
              ? tr(
                  'Удаляет k3s и весь кластер на этом сервере.',
                  'Removes k3s and the whole cluster on this server.',
                )
              : tr('Этот сервер — нода k3s (агент).', 'This server is a k3s node (agent).')
          }>
          <ListRow
            icon={{ ios: 'trash', android: 'delete', web: 'delete' }}
            iconColor="#FF3B30"
            title={
              k3sKind === 'server'
                ? tr('Удалить k3s', 'Remove k3s')
                : tr('Удалить k3s-agent', 'Remove k3s-agent')
            }
            titleColor="#FF3B30"
            onPress={busy ? undefined : removeK3s}
            right={busy === 'rm-k3s' ? <ActivityIndicator /> : undefined}
          />
        </ListSection>
      )}

      {(busy || job) && (
        <View style={styles.job}>
          <JobLog title={tr('Выполнение', 'Progress')} job={job} running={!!busy} />
        </View>
      )}
      {noKube && !busy && job && (
        <Button
          title={tr('Проверить снова', 'Check again')}
          variant="secondary"
          onPress={q.refresh}
        />
      )}
      <ThemedText type="small" themeColor="textSecondary" style={styles.note}>
        {tr(
          'Команды выполняются через kubectl на сервере, с правами root.',
          'Commands run through kubectl on the server, as root.',
        )}
      </ThemedText>
    </Screen>
  );
}

const ICONS = {
  pods: {
    icon: { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' },
    color: '#326CE5',
  },
  workloads: {
    icon: { ios: 'square.stack.3d.up.fill', android: 'layers', web: 'layers' },
    color: '#5856D6',
  },
  net: { icon: { ios: 'network', android: 'lan', web: 'lan' }, color: '#34C759' },
  config: { icon: { ios: 'key.fill', android: 'key', web: 'key' }, color: '#FF9500' },
  helm: { icon: { ios: 'helm', android: 'sailing', web: 'sailing' }, color: '#0F1689' },
  apply: {
    icon: { ios: 'doc.text.fill', android: 'description', web: 'description' },
    color: '#8E8E93',
  },
} as const;

function NavRow({
  id,
  path,
  title,
  hint,
  icon,
}: {
  id: string;
  path: 'k8s-pods' | 'k8s-workloads' | 'k8s-net' | 'k8s-config' | 'k8s-helm' | 'k8s-apply';
  title: string;
  hint: string;
  icon: keyof typeof ICONS;
}) {
  return (
    <ListRow
      icon={ICONS[icon].icon}
      iconColor={ICONS[icon].color}
      title={title}
      subtitle={hint}
      chevron
      onPress={() => router.push({ pathname: `/server/[id]/${path}`, params: { id } })}
    />
  );
}

const styles = StyleSheet.create({
  headerBtn: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
  chips: { gap: Spacing.two, paddingVertical: Spacing.two },
  job: { marginTop: Spacing.three },
  note: { textAlign: 'center', marginTop: Spacing.three },
});
