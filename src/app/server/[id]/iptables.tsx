import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { FoldIcon, ListRow, ListSection } from '@/components/grouped-list';
import { IptablesForm } from '@/components/iptables-form';
import { offerKeepSsh } from '@/components/keep-ssh';
import { RowActions } from '@/components/row-actions';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ScreenSkeleton } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { Card, confirmAction, ErrorText, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { pl, tr } from '@/lib/i18n';
import {
  addRule,
  deleteRule,
  describeRule,
  IPTABLES_COMMAND,
  parseIptables,
  reapplyRules,
  removeRule,
  ruleKey,
  ruleText,
  type IpRule,
  type Owner,
  type OwnRule,
} from '@/lib/iptables';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState } from '@/lib/refresh-tracker';
import { getServer, type Server } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });
/** Rows shown before «show more»: Kubernetes and fail2ban write thousands. */
const STEP = 50;

const keyOf = (r: IpRule) => `${r.v} ${r.table} ${r.chain} ${r.num} ${r.text}`;

const haptic = () => {
  if (Platform.OS !== 'web')
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
};

const bootWarning = () =>
  notify(
    tr('Правило действует до перезагрузки', 'The rule lasts until a reboot'),
    tr(
      'На этом сервере не получилось включать правила при запуске: после перезагрузки включите их здесь заново.',
      'This server could not be set to apply the rules at startup: after a reboot turn them on here again.',
    ),
  );

export default function IptablesScreen() {
  // From «Ports & firewall»: the form opens with the port filled in.
  const { id, port, proto } = useLocalSearchParams<{ id: string; port?: string; proto?: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const q = useShellQuery(id, IPTABLES_COMMAND, parseIptables, { root: true });
  const [busy, setBusy] = useBusyState<string | null>(null, 'busy');
  const [form, setForm] = useState(!!port);
  const [v, setV] = useState<4 | 6>(4);
  const [open, setOpen] = useState<string | null>(null);
  const [shown, setShown] = useState<Record<string, number>>({});

  const d = q.data;
  const rules = (d?.rules ?? []).filter((r) => r.v === v);
  const custom = rules.filter((r) => !r.owner);
  const owners = [...new Set(rules.map((r) => r.owner))].filter(
    (o): o is Owner => !!o && o !== 'ServerMonitor',
  );
  const policy = d?.input[v];

  const act = async (key: string, work: (s: Server) => Promise<void>) => {
    const server = getServer(id);
    if (!server || busy) return;
    setBusy(key);
    try {
      await work(server);
      haptic();
    } catch (e) {
      notify(
        tr('Не получилось', "Didn't work"),
        privacy.text(e instanceof Error ? e.message : String(e)),
      );
    } finally {
      setBusy(null);
      q.refresh();
    }
  };

  const add = async (r: OwnRule) => {
    const server = getServer(id);
    if (!server) return;
    const done = await offerKeepSsh((keep) => addRule(server, r, keep));
    if (!done) return;
    const { boot } = done;
    haptic();
    setForm(false);
    q.refresh();
    if (!boot) bootWarning();
  };

  const remove = async (r: OwnRule) => {
    const sure = await confirmAction(
      tr('Удалить правило?', 'Delete the rule?'),
      ruleText(r, privacy.host),
      tr('Удалить', 'Delete'),
    );
    if (sure) await act(ruleKey(r), async (s) => void (await removeRule(s, r)));
  };

  const drop = async (r: IpRule) => {
    const sure = await confirmAction(
      tr('Удалить правило?', 'Delete the rule?'),
      `${privacy.text(r.text)}\n\n${tr(
        'Если его добавляет какая-то программа или скрипт, после перезагрузки оно появится снова.',
        'If a program or a script adds it, it comes back after a reboot.',
      )}`,
      tr('Удалить', 'Delete'),
    );
    if (sure) await act(keyOf(r), (s) => deleteRule(s, r));
  };

  const row = (r: IpRule) => {
    const key = keyOf(r);
    const about = describeRule(r.text, privacy.host);
    const isOpen = open === key;
    return (
      <ListRow
        key={key}
        icon={
          about.blocks
            ? { ios: 'nosign', android: 'block', web: 'block' }
            : about.allows
              ? { ios: 'checkmark', android: 'check', web: 'check' }
              : { ios: 'arrow.triangle.branch', android: 'alt_route', web: 'alt_route' }
        }
        iconColor={about.blocks ? '#FF3B30' : about.allows ? '#34C759' : '#8E8E93'}
        title={about.title}
        subtitle={[
          r.table === 'nat' ? `nat, ${r.chain}` : r.chain,
          ...about.details,
          r.packets
            ? tr(
                `${r.packets} ${pl(r.packets, 'пакет', 'пакета', 'пакетов', '', '')}`,
                `${r.packets} ${r.packets === 1 ? 'packet' : 'packets'}`,
              )
            : '',
        ]
          .filter(Boolean)
          .join(', ')}
        extra={
          isOpen ? (
            <View>
              <ThemedText selectable style={[styles.raw, { color: theme.textSecondary }]}>
                {privacy.text(r.text)}
              </ThemedText>
              {!r.owner && (
                <RowActions
                  disabled={!!busy}
                  actions={[
                    {
                      icon: { ios: 'trash', android: 'delete', web: 'delete' },
                      label: tr('Удалить', 'Delete'),
                      danger: true,
                      onPress: () => void drop(r),
                    },
                  ]}
                />
              )}
            </View>
          ) : undefined
        }
        right={busy === key ? <ActivityIndicator /> : <FoldIcon open={isOpen} />}
        onPress={() => setOpen(isOpen ? null : key)}
      />
    );
  };

  const rows = (key: string, list: IpRule[]) => {
    const n = shown[key] ?? STEP;
    return [
      ...list.slice(0, n).map(row),
      ...(list.length > n
        ? [
            <Pressable
              key="more"
              style={styles.more}
              onPress={() => setShown((s) => ({ ...s, [key]: n + 100 }))}>
              <ThemedText style={[styles.link, { color: theme.accent }]}>
                {tr(`Показать ещё, всего ${list.length}`, `Show more of ${list.length}`)}
              </ThemedText>
            </Pressable>,
          ]
        : []),
    ];
  };

  return (
    <Screen refreshing={q.loading && !!d} onRefresh={q.refresh}>
      <ErrorText error={q.error && privacy.text(q.error.message)} />
      {!d && q.loading && <ScreenSkeleton sections={[2, 4]} />}

      {d?.none && (
        <Card>
          <ThemedText style={styles.title}>
            {tr('На сервере нет iptables', 'There is no iptables on the server')}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            {tr(
              'Порты можно открывать и закрывать на экране «Порты и файрвол».',
              'Open and close ports on the Ports & firewall screen.',
            )}
          </ThemedText>
        </Card>
      )}

      {d?.off && (
        <Card>
          <ThemedText style={[styles.title, { color: theme.danger }]}>
            {tr('Ваши правила сейчас не действуют', 'Your rules are not in force')}
          </ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            {tr(
              'Что-то сбросило их на сервере. Список сохранился.',
              'Something has cleared them on the server. The list is kept.',
            )}
          </ThemedText>
          <Button
            title={tr('Включить снова', 'Turn on again')}
            loading={busy === 'reapply'}
            disabled={!!busy}
            onPress={() => void act('reapply', async (s) => void (await reapplyRules(s)))}
          />
        </Card>
      )}

      {d && !d.none && (
        <>
          <ListSection
            header={tr('Ваши правила', 'Your rules')}
            footer={
              d.firewalld
                ? tr(
                    'На сервере работает firewalld: запреты отсюда действуют, а открывать порты нужно в нём.',
                    'firewalld is running: denials made here work, but ports have to be opened in firewalld.',
                  )
                : tr(
                    'Действуют раньше остальных, в том числе ufw и Docker, и сохраняются после перезагрузки.',
                    'Applied before all others, ufw and Docker included, and kept after a reboot.',
                  )
            }>
            {d.own.map((r) => (
              <ListRow
                key={`${r.action} ${ruleKey(r)}`}
                icon={
                  r.action === 'deny'
                    ? { ios: 'nosign', android: 'block', web: 'block' }
                    : { ios: 'checkmark', android: 'check', web: 'check' }
                }
                iconColor={r.action === 'deny' ? '#FF3B30' : '#34C759'}
                title={ruleText(r, privacy.host)}
                right={
                  busy === ruleKey(r) ? (
                    <ActivityIndicator />
                  ) : (
                    <Pressable
                      hitSlop={10}
                      disabled={!!busy}
                      accessibilityRole="button"
                      onPress={() => void remove(r)}>
                      <ThemedText style={[styles.link, { color: theme.danger }]}>
                        {tr('Удалить', 'Delete')}
                      </ThemedText>
                    </Pressable>
                  )
                }
              />
            ))}
            <ListRow
              key="add"
              icon={{ ios: 'plus', android: 'add', web: 'add' }}
              iconColor="#0A84FF"
              title={tr('Добавить правило', 'Add a rule')}
              titleColor={theme.accent}
              onPress={busy ? undefined : () => setForm(true)}
            />
          </ListSection>

          <SegmentedControl
            value={v}
            onChange={setV}
            options={[
              { value: 4, label: 'IPv4' },
              { value: 6, label: 'IPv6' },
            ]}
          />

          <ListSection
            header={tr('Другие правила', 'Other rules')}
            footer={
              policy
                ? policy === 'ACCEPT'
                  ? tr(
                      'Входящие подключения, для которых нет правила, сервер пропускает.',
                      'Incoming connections with no rule for them are let in.',
                    )
                  : tr(
                      'Входящие подключения, для которых нет правила, сервер отклоняет.',
                      'Incoming connections with no rule for them are dropped.',
                    )
                : undefined
            }>
            {custom.length ? (
              rows('custom', custom)
            ) : (
              <ThemedText key="none" type="small" themeColor="textSecondary" style={styles.empty}>
                {tr('Правил, добавленных вручную, нет', 'No rules added by hand')}
              </ThemedText>
            )}
          </ListSection>

          {owners.map((o) => {
            const list = rules.filter((r) => r.owner === o);
            const isOpen = !!shown[`open ${o}`];
            return (
              <ListSection
                key={o}
                header={`${o} · ${list.length}`}
                collapsed={!isOpen}
                onHeaderPress={() => setShown((s) => ({ ...s, [`open ${o}`]: isOpen ? 0 : 1 }))}
                footer={tr(
                  `Этими правилами управляет ${o}, поэтому здесь их можно только посмотреть.`,
                  `${o} manages these rules, so here they can only be viewed.`,
                )}>
                {rows(o, list)}
              </ListSection>
            );
          })}
        </>
      )}

      {form && d && !d.none && (
        <IptablesForm
          port={port}
          proto={proto === 'udp' ? 'udp' : 'tcp'}
          onSave={add}
          onClose={() => setForm(false)}
        />
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  raw: { fontFamily: MONO, fontSize: 12, lineHeight: 17, marginTop: 6 },
  link: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  more: { minHeight: 48, alignItems: 'center', justifyContent: 'center' },
  empty: { padding: 16 },
});
