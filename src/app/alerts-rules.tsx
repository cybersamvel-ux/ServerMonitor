import type { SymbolViewProps } from 'expo-symbols';
import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { BulkResults, type BulkRow } from '@/components/panel-bulk';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ScopeSection, useServerScope } from '@/components/server-scope';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, Field, Input } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { applyBulk, type BulkChange, type BulkChanges, type BulkMetric } from '@/lib/bulk-alerts';
import { useDeviceKey } from '@/lib/device-key';
import { forEachServer } from '@/lib/fleet-ops';
import { pl, tr } from '@/lib/i18n';
import { getRules, setRules } from '@/lib/notify-extras';

type Meta = {
  key: BulkMetric;
  title: string;
  icon: SymbolViewProps['name'];
  color: string;
  /** Thresholds to choose from, and the one to start with. */
  values?: number[];
  initial?: number;
  unit?: string;
  duration?: boolean;
};
const percent = { values: [70, 80, 90, 95], initial: 90, unit: '%', duration: true };
const days = tr(' дн.', ' d');
const box = { ios: 'shippingbox.fill', android: 'inventory_2', web: 'inventory_2' } as const;

const GROUPS: { title: string; items: Meta[] }[] = [
  {
    title: tr('Сервер', 'Server'),
    items: [
      {
        key: 'cpu',
        title: tr('Процессор', 'CPU'),
        icon: { ios: 'cpu', android: 'memory', web: 'memory' },
        color: '#007AFF',
        ...percent,
      },
      {
        key: 'memory',
        title: tr('Память', 'Memory'),
        icon: { ios: 'memorychip', android: 'memory', web: 'memory' },
        color: '#34C759',
        ...percent,
      },
      {
        key: 'disk',
        title: tr('Диск', 'Disk'),
        icon: { ios: 'internaldrive', android: 'storage', web: 'storage' },
        color: '#FF9500',
        ...percent,
      },
      {
        key: 'swap',
        title: 'Swap',
        icon: { ios: 'arrow.left.arrow.right', android: 'swap_horiz', web: 'swap_horiz' },
        color: '#AF52DE',
        ...percent,
      },
      {
        key: 'load1',
        title: tr('Средняя нагрузка', 'Load average'),
        icon: { ios: 'gauge.with.dots.needle.67percent', android: 'speed', web: 'speed' },
        color: '#5856D6',
        values: [1, 2, 4, 8],
        initial: 4,
        duration: true,
      },
    ],
  },
  {
    title: tr('Состояние диска', 'Disk state'),
    items: [
      {
        key: 'disk_days',
        title: tr('Диск скоро заполнится', 'Disk filling up soon'),
        icon: { ios: 'chart.line.uptrend.xyaxis', android: 'trending_up', web: 'trending_up' },
        color: '#FF9500',
        values: [3, 7, 14, 30],
        initial: 7,
        unit: days,
      },
      {
        key: 'inodes',
        title: tr('Заканчиваются inode', 'Running out of inodes'),
        icon: { ios: 'doc.on.doc', android: 'file_copy', web: 'file_copy' },
        color: '#AF52DE',
        values: [80, 90, 95],
        initial: 90,
        unit: '%',
      },
      {
        key: 'disk_health',
        title: tr('Проблема с дисками', 'Disk problem'),
        icon: { ios: 'stethoscope', android: 'health_and_safety', web: 'health_and_safety' },
        color: '#FF3B30',
      },
    ],
  },
  {
    title: tr('Контейнеры и сайты', 'Containers and sites'),
    items: [
      {
        key: 'container_down',
        title: tr('Любой контейнер упал', 'Any container down'),
        icon: box,
        color: '#0A84FF',
      },
      {
        key: 'container_unhealthy',
        title: tr('Любой контейнер нездоров', 'Any container unhealthy'),
        icon: box,
        color: '#FF9500',
      },
      {
        key: 'site_down',
        title: tr('Сайт не отвечает', 'Site down'),
        icon: { ios: 'globe', android: 'language', web: 'language' },
        color: '#30B0C7',
      },
      {
        key: 'ssl_days',
        title: tr('Истекает SSL-сертификат', 'SSL certificate expiring'),
        icon: { ios: 'lock.fill', android: 'lock', web: 'lock' },
        color: '#30B0C7',
        values: [7, 14, 21, 30],
        initial: 14,
        unit: days,
      },
    ],
  },
  {
    title: tr('Безопасность и сеть', 'Security and network'),
    items: [
      {
        key: 'login_new',
        title: tr('Вход с нового адреса', 'Login from a new address'),
        icon: { ios: 'person.badge.key.fill', android: 'login', web: 'login' },
        color: '#FF3B30',
      },
      {
        key: 'security_updates',
        title: tr('Обновления безопасности висят', 'Security updates pending'),
        icon: { ios: 'lock.shield.fill', android: 'security', web: 'security' },
        color: '#FF9500',
        values: [1, 3, 7, 14],
        initial: 7,
        unit: days,
      },
      {
        key: 'net_usage',
        title: tr('Канал забит', 'Link saturated'),
        icon: { ios: 'network', android: 'lan', web: 'lan' },
        color: '#34C759',
        ...percent,
      },
    ],
  },
];

const DURATIONS = [
  { value: 0, label: tr('сразу', 'now') },
  { value: 60, label: tr('1 мин', '1 min') },
  { value: 300, label: tr('5 мин', '5 min') },
  { value: 900, label: tr('15 мин', '15 min') },
];

/** Switches alert rules on or off on many servers at once; the rest of their rules stay. */
export default function BulkRulesScreen() {
  const scope = useServerScope();
  const phoneKey = useDeviceKey().key;
  const [changes, setChanges] = useState<BulkChanges>({});
  const [open, setOpen] = useState<BulkMetric | null>(null);
  const [units, setUnits] = useState('');
  const [unitsOn, setUnitsOn] = useState(true);
  const [busy, setBusy] = useState(false);
  const [rows, setRows] = useState<BulkRow[]>([]);
  const { servers } = scope;
  const names = units.split(/[\s,;]+/).filter(Boolean);
  const badName = names.find((n) => !/^[\w@.:-]+$/.test(n));
  const count = Object.keys(changes).length + names.length;

  const change = (key: BulkMetric, c: BulkChange | null) =>
    setChanges((x) => {
      const next = { ...x };
      if (c) next[key] = c;
      else delete next[key];
      return next;
    });
  const pick = (m: Meta, v: 'keep' | 'on' | 'off') => {
    if (v === 'keep') change(m.key, null);
    else if (v === 'off') change(m.key, { on: false });
    else
      change(m.key, {
        on: true,
        threshold: m.initial,
        forSeconds: m.duration ? 300 : undefined,
      });
  };

  const apply = async () => {
    if (
      !(await confirmAction(
        tr('Применить правила?', 'Apply the rules?'),
        tr(
          `Изменений: ${count}, серверов: ${servers.length}. Остальные правила на них не тронутся.`,
          `Changes: ${count}, servers: ${servers.length}. Their other rules stay as they are.`,
        ),
        tr('Применить', 'Apply'),
        false,
      ))
    )
      return;
    setBusy(true);
    setRows([]);
    const got: BulkRow[] = [];
    await forEachServer(
      servers,
      async (s) =>
        setRules(
          s,
          applyBulk(await getRules(s), changes, { names, on: unitsOn }, phoneKey?.fingerprint),
        ),
      (r) => {
        got.push({
          line: r.server.name,
          ok: !r.error,
          message: r.error ?? tr('применено', 'applied'),
        });
        setRows([...got]);
      },
    );
    setBusy(false);
  };

  const state = (m: Meta) => {
    const c = changes[m.key];
    if (!c) return tr('не менять', 'leave as is');
    if (!c.on) return tr('выключить', 'turn off');
    const value = c.threshold != null ? ` · ${c.threshold}${m.unit ?? ''}` : '';
    return tr('включить', 'turn on') + value;
  };

  return (
    <Screen>
      <ScopeSection scope={scope} header={tr('1. Серверы', '1. Servers')} />
      {GROUPS.map((g, i) => (
        <ListSection
          key={g.title}
          header={i ? g.title : tr(`2. Правила: ${g.title}`, `2. Rules: ${g.title}`)}>
          {g.items.map((m) => {
            const c = changes[m.key];
            return (
              <View key={m.key}>
                <ListRow
                  icon={m.icon}
                  iconColor={c ? m.color : '#8E8E93'}
                  title={m.title}
                  subtitle={state(m)}
                  chevron
                  onPress={() => setOpen(open === m.key ? null : m.key)}
                />
                {open === m.key && (
                  <View style={styles.editor}>
                    <SegmentedControl<'keep' | 'on' | 'off'>
                      value={c ? (c.on ? 'on' : 'off') : 'keep'}
                      onChange={(v) => pick(m, v)}
                      options={[
                        { value: 'keep', label: tr('Не менять', 'Leave') },
                        { value: 'on', label: tr('Включить', 'On') },
                        { value: 'off', label: tr('Выключить', 'Off') },
                      ]}
                    />
                    {c?.on && m.values && (
                      <SegmentedControl<number>
                        value={c.threshold ?? m.values[0]}
                        onChange={(threshold) => change(m.key, { ...c, threshold })}
                        options={m.values.map((v) => ({ value: v, label: `${v}${m.unit ?? ''}` }))}
                      />
                    )}
                    {c?.on && m.duration && (
                      <SegmentedControl<number>
                        value={c.forSeconds ?? 300}
                        onChange={(forSeconds) => change(m.key, { ...c, forSeconds })}
                        options={DURATIONS}
                      />
                    )}
                  </View>
                )}
              </View>
            );
          })}
        </ListSection>
      ))}
      <ListSection header={tr('Сервисы', 'Services')}>
        <View style={styles.editor}>
          <Field
            label={tr('Имена сервисов', 'Service names')}
            hint={tr(
              'Через запятую. Где такого сервиса нет, он будет считаться упавшим.',
              'Comma separated. A server without the service will report it as down.',
            )}>
            <Input value={units} onChangeText={setUnits} placeholder="nginx, postgresql" />
          </Field>
          {names.length > 0 && (
            <SegmentedControl<'on' | 'off'>
              value={unitsOn ? 'on' : 'off'}
              onChange={(v) => setUnitsOn(v === 'on')}
              options={[
                { value: 'on', label: tr('Следить', 'Watch') },
                { value: 'off', label: tr('Не следить', 'Stop watching') },
              ]}
            />
          )}
        </View>
      </ListSection>
      {badName && (
        <ThemedText type="small" themeColor="textSecondary" style={styles.pad}>
          {tr(`Некорректное имя сервиса: ${badName}`, `Invalid service name: ${badName}`)}
        </ThemedText>
      )}
      {rows.length > 0 && <BulkResults rows={rows} />}
      <Button
        title={tr(
          `Применить на ${servers.length} ${pl(servers.length, 'сервере', 'серверах', 'серверах', '', '')}`,
          `Apply on ${servers.length} ${pl(servers.length, '', '', '', 'server', 'servers')}`,
        )}
        loading={busy}
        disabled={busy || !count || !servers.length || !!badName}
        onPress={() => void apply()}
      />
    </Screen>
  );
}

const styles = StyleSheet.create({
  editor: { paddingHorizontal: Spacing.three, paddingVertical: Spacing.two, gap: Spacing.two },
  pad: { paddingHorizontal: Spacing.three },
});
