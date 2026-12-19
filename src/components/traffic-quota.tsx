import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { Pressable, StyleSheet, TextInput, View } from 'react-native';

import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { Skeleton } from '@/components/skeleton';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { isEn, locale, tr } from '@/lib/i18n';
import { useLevelColor } from '@/lib/levels';
import { forecast, lastDays, type DayTotal } from '@/lib/traffic';

export type TrafficStatus = {
  config: {
    iface: string;
    quotaGB: number;
    count: 'both' | 'in' | 'out';
    resetDay: number;
    capacityMbit: number;
  };
  iface: string;
  ifaces: string[];
  counting: boolean;
  periodStart: string;
  periodEnd: string;
  rx: number;
  tx: number;
  used: number;
  quotaBytes: number;
  prevStart?: string;
  prevUsed: number;
  days: DayTotal[];
  since: number;
};

const QUOTAS: [number, string][] = [
  [0, tr('Без лимита', 'No limit')],
  [1000, tr('1 ТБ', '1 TB')],
  [2000, tr('2 ТБ', '2 TB')],
  [5000, tr('5 ТБ', '5 TB')],
  [10000, tr('10 ТБ', '10 TB')],
];
const SPEEDS: [number, string][] = [
  [0, tr('Не знаю', 'Not sure')],
  [100, tr('100 Мбит', '100 Mbit')],
  [1000, tr('1 Гбит', '1 Gbit')],
  [10000, tr('10 Гбит', '10 Gbit')],
];

/** Decimal units, as hosters count: 1 ГБ = 10^9 байт. */
export function formatTraffic(bytes: number) {
  const dec = (s: string) => (isEn ? s : s.replace('.', ','));
  if (bytes >= 1e12) return `${dec((bytes / 1e12).toFixed(2))} ${tr('ТБ', 'TB')}`;
  if (bytes >= 1e9) return `${dec((bytes / 1e9).toFixed(bytes >= 1e11 ? 0 : 1))} ${tr('ГБ', 'GB')}`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} ${tr('МБ', 'MB')}`;
  return `${Math.round(bytes / 1e3)} ${tr('КБ', 'KB')}`;
}

const dateLabel = (iso: string) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString(locale, { day: 'numeric', month: 'long' });

const countBytes = (c: TrafficStatus['config']['count'], d: DayTotal) =>
  c === 'in' ? d.rx : c === 'out' ? d.tx : d.rx + d.tx;

/** Agent traffic accounting (0.2.4+); shared by the screen and the card. */
export function useTrafficStatus(serverId: string | undefined) {
  const version = useAgentQuery<AgentVersion>(serverId, ['version']);
  const supported = agentAtLeast(version.data?.version, '0.2.4');
  const q = useAgentQuery<TrafficStatus>(supported ? serverId : undefined, ['traffic', 'status'], {
    root: true,
    pollMs: 30_000,
  });
  return { version, supported, q };
}

export type TrafficStatusQuery = ReturnType<typeof useTrafficStatus>;

/** Monthly traffic against the hosting plan's limit, with its settings. */
export function TrafficQuota({
  serverId,
  status: { version, supported, q },
}: {
  serverId: string;
  status: TrafficStatusQuery;
}) {
  const theme = useTheme();
  const levelColor = useLevelColor();
  const { run, busy } = useAgentAction(serverId);
  const [editing, setEditing] = useState(false);
  const [picked, setPicked] = useState<string | null>(null);

  if (version.error && !version.data)
    return (
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
          {(version.error as { code?: string }).code === 'NOT_INSTALLED'
            ? tr(
                'Трафик за месяц и лимит тарифа считает агент. Установите его на экране сервера.',
                "The agent counts monthly traffic and the plan's quota. Install it on the server screen.",
              )
            : version.error.message}
        </ThemedText>
      </View>
    );
  if (version.data && !supported) {
    return (
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText style={styles.title}>{tr('Лимит трафика', 'Traffic quota')}</ThemedText>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
          {tr(
            'Учёт трафика по месяцам, лимит тарифа и алерты, когда канал забит, работают с агентом 0.2.4 или новее. Обновить агент можно на дашборде сервера.',
            'Monthly traffic accounting, the plan quota and link saturation alerts need agent 0.2.4 or newer. You can update the agent from the server dashboard.',
          )}
        </ThemedText>
      </View>
    );
  }
  const s = q.data;
  if (!s) {
    return q.error ? (
      <ThemedText style={[styles.sub, { color: theme.danger }]}>{q.error.message}</ThemedText>
    ) : (
      <View style={styles.skeleton}>
        <Skeleton width="70%" height={13} />
        <Skeleton height={8} radius={4} />
      </View>
    );
  }

  const cfg = s.config;
  // When the data was fetched; keeps render pure.
  const now = q.updatedAt ?? s.since;
  const pct = s.quotaBytes > 0 ? (s.used / s.quotaBytes) * 100 : null;
  const startedLate = s.since > new Date(`${s.periodStart}T00:00:00`).getTime() + 864e5;
  const byEnd = forecast(s, now);
  const over = byEnd != null && s.quotaBytes > 0 && byEnd > s.quotaBytes;
  const color = pct == null ? theme.accent : levelColor(pct);
  const recent = lastDays(s.days, 14);
  const day = recent.find((d) => d.date === picked) ?? recent[recent.length - 1];
  const maxDay = Math.max(1, ...recent.map((d) => countBytes(cfg.count, d)));

  const save = (args: string[]) => run(['traffic', 'set', ...args], { onDone: q.refresh });

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.head}>
        <View style={styles.flex}>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              `С ${dateLabel(s.periodStart)} до ${dateLabel(s.periodEnd)}`,
              `${dateLabel(s.periodStart)} – ${dateLabel(s.periodEnd)}`,
            )}
          </ThemedText>
          <ThemedText style={styles.big}>
            {formatTraffic(s.used)}
            {s.quotaBytes > 0 && (
              <ThemedText style={[styles.of, { color: theme.textSecondary }]}>
                {` ${tr('из', 'of')} ${formatTraffic(s.quotaBytes)}`}
              </ThemedText>
            )}
          </ThemedText>
        </View>
        <Pressable
          hitSlop={8}
          onPress={() => setEditing((v) => !v)}
          accessibilityRole="button"
          accessibilityLabel={tr('Лимит и учёт', 'Quota and counting')}
          style={[styles.gear, { backgroundColor: theme.backgroundSelected }]}>
          <SymbolView
            name={
              editing
                ? { ios: 'xmark', android: 'close', web: 'close' }
                : { ios: 'slider.horizontal.3', android: 'tune', web: 'tune' }
            }
            size={15}
            tintColor={theme.text}
          />
        </Pressable>
      </View>

      {pct != null && (
        <View style={[styles.track, { backgroundColor: theme.backgroundSelected }]}>
          <View
            style={[styles.fill, { width: `${Math.min(100, pct)}%`, backgroundColor: color }]}
          />
        </View>
      )}

      <View>
        {pct != null && (
          <Fact
            label={tr('Израсходовано', 'Used')}
            value={`${Math.round(pct)}%`}
            color={pct >= 80 ? color : undefined}
          />
        )}
        <Fact
          label={tr('Входящий', 'Incoming')}
          value={`↓ ${formatTraffic(s.rx)}`}
          dim={cfg.count === 'out'}
        />
        <Fact
          label={tr('Исходящий', 'Outgoing')}
          value={`↑ ${formatTraffic(s.tx)}`}
          dim={cfg.count === 'in'}
        />
        {byEnd != null && (
          <Fact
            label={
              over
                ? tr('К концу периода, больше лимита', 'By the end, over the quota')
                : tr('К концу периода', 'By the end of the period')
            }
            value={`≈ ${formatTraffic(byEnd)}`}
            color={over ? theme.danger : undefined}
          />
        )}
        {!!s.prevStart && (
          <Fact label={tr('Прошлый период', 'Last period')} value={formatTraffic(s.prevUsed)} />
        )}
      </View>
      {cfg.count !== 'both' && (
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {cfg.count === 'out'
            ? tr('В лимит идёт только исходящий.', 'Only outgoing counts towards the quota.')
            : tr('В лимит идёт только входящий.', 'Only incoming counts towards the quota.')}
        </ThemedText>
      )}
      {pct == null && !editing && (
        <Pressable onPress={() => setEditing(true)} hitSlop={6}>
          <ThemedText style={[styles.sub, { color: theme.accent }]}>
            {tr('Указать лимит тарифа и скорость порта', 'Set plan quota and port speed')}
          </ThemedText>
        </Pressable>
      )}
      {startedLate && (
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {tr(
            `Учёт идёт с ${new Date(s.since).toLocaleDateString(locale)}: что было раньше, агент не видел.`,
            `Counting since ${new Date(s.since).toLocaleDateString(locale)}: the agent did not see earlier traffic.`,
          )}
        </ThemedText>
      )}
      {!s.counting && (
        <ThemedText style={[styles.small, { color: theme.warning }]}>
          {tr(
            'Демон агента не запущен — трафик сейчас не считается.',
            'The agent daemon is not running — traffic is not being counted.',
          )}
        </ThemedText>
      )}

      {/* Last 14 days, a tap shows the day's numbers */}
      {recent.length > 1 && (
        <View style={styles.days}>
          <View style={styles.dayHead}>
            <ThemedText style={styles.dayName}>
              {s.counting && day === recent[recent.length - 1]
                ? tr('Сегодня', 'Today')
                : dateLabel(day.date)}
            </ThemedText>
            <ThemedText style={[styles.sub, styles.number, { color: theme.textSecondary }]}>
              {`↓ ${formatTraffic(day.rx)}  ↑ ${formatTraffic(day.tx)}`}
            </ThemedText>
          </View>
          <View style={styles.bars}>
            {recent.map((d) => (
              <Pressable
                key={d.date}
                onPress={() => setPicked(d.date)}
                accessibilityRole="button"
                accessibilityLabel={`${dateLabel(d.date)}: ${formatTraffic(countBytes(cfg.count, d))}`}
                style={styles.barCol}>
                <View
                  style={[
                    styles.bar,
                    {
                      height: Math.max(2, (countBytes(cfg.count, d) / maxDay) * 52),
                      backgroundColor: theme.accent,
                      opacity: d === day ? 1 : 0.4,
                    },
                  ]}
                />
              </Pressable>
            ))}
          </View>
          <View style={styles.dayHead}>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {dateLabel(recent[0].date)}
            </ThemedText>
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {s.counting ? tr('сегодня', 'today') : dateLabel(recent[recent.length - 1].date)}
            </ThemedText>
          </View>
        </View>
      )}

      {editing && (
        <Settings
          status={s}
          busy={!!busy}
          onSave={save}
          onReset={() =>
            run(['traffic', 'reset'], {
              confirm: [
                tr('Обнулить счётчик?', 'Reset the counter?'),
                tr(
                  'Трафик текущего периода начнёт считаться с нуля. Удобно, чтобы сверить счётчик с панелью хостера.',
                  'Traffic for the current period will count from zero. Handy for matching your hosting panel.',
                ),
              ],
              onDone: q.refresh,
            })
          }
        />
      )}
    </View>
  );
}

function Fact({
  label,
  value,
  color,
  dim,
}: {
  label: string;
  value: string;
  color?: string;
  /** Not counted by the hosting plan. */
  dim?: boolean;
}) {
  const theme = useTheme();
  return (
    <View style={[styles.fact, dim && styles.dim]}>
      <ThemedText style={[styles.factText, styles.flex, { color: theme.textSecondary }]}>
        {label}
      </ThemedText>
      <ThemedText style={[styles.factText, styles.number, { color: color ?? theme.text }]}>
        {value}
      </ThemedText>
    </View>
  );
}

function Settings({
  status,
  busy,
  onSave,
  onReset,
}: {
  status: TrafficStatus;
  busy: boolean;
  onSave: (args: string[]) => void;
  onReset: () => void;
}) {
  const theme = useTheme();
  const cfg = status.config;
  const [quota, setQuota] = useState(
    QUOTAS.some(([v]) => v === cfg.quotaGB) ? '' : String(cfg.quotaGB),
  );
  const [day, setDay] = useState(String(cfg.resetDay));
  const [speed, setSpeed] = useState(
    SPEEDS.some(([v]) => v === cfg.capacityMbit) ? '' : String(cfg.capacityMbit),
  );
  const dayNum = Number(day);
  const dayOk = Number.isInteger(dayNum) && dayNum >= 1 && dayNum <= 28;

  return (
    <View style={[styles.settings, { borderTopColor: theme.border }]}>
      <ThemedText style={styles.label}>
        {tr('Лимит тарифа в месяц', 'Monthly plan quota')}
      </ThemedText>
      <View style={styles.chips}>
        {QUOTAS.map(([v, label]) => (
          <Chip
            key={v}
            label={label}
            active={cfg.quotaGB === v && !quota}
            disabled={busy}
            onPress={() => {
              setQuota('');
              onSave([`quota=${v}`]);
            }}
          />
        ))}
      </View>
      <View style={styles.inputRow}>
        <TextInput
          value={quota}
          onChangeText={setQuota}
          placeholder={tr('Свой лимит, ГБ', 'Custom quota, GB')}
          placeholderTextColor={theme.textSecondary}
          keyboardType="decimal-pad"
          style={[styles.input, { backgroundColor: theme.backgroundSelected, color: theme.text }]}
        />
        <SaveButton
          disabled={busy || !(Number(quota.replace(',', '.')) > 0)}
          onPress={() => onSave([`quota=${Number(quota.replace(',', '.'))}`])}
        />
      </View>

      <ThemedText style={styles.label}>
        {tr('Что считает хостер', 'What your host counts')}
      </ThemedText>
      <SegmentedControl
        value={cfg.count}
        onChange={(v) => onSave([`count=${v}`])}
        options={[
          { value: 'both', label: tr('Всё', 'All') },
          { value: 'out', label: tr('Исходящий', 'Outgoing') },
          { value: 'in', label: tr('Входящий', 'Incoming') },
        ]}
      />

      <ThemedText style={styles.label}>
        {tr('День сброса счётчика', 'Counter reset day')}
      </ThemedText>
      <View style={styles.inputRow}>
        <TextInput
          value={day}
          onChangeText={setDay}
          placeholder="1–28"
          placeholderTextColor={theme.textSecondary}
          keyboardType="number-pad"
          style={[styles.input, { backgroundColor: theme.backgroundSelected, color: theme.text }]}
        />
        <SaveButton
          disabled={busy || !dayOk || dayNum === cfg.resetDay}
          onPress={() => onSave([`resetDay=${dayNum}`])}
        />
      </View>
      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
        {tr(
          `Обычно это день оплаты тарифа. Сейчас период с ${dateLabel(status.periodStart)}.`,
          `Usually your billing day. The current period started ${dateLabel(status.periodStart)}.`,
        )}
      </ThemedText>

      <ThemedText style={styles.label}>{tr('Скорость порта', 'Port speed')}</ThemedText>
      <View style={styles.chips}>
        {SPEEDS.map(([v, label]) => (
          <Chip
            key={v}
            label={label}
            active={cfg.capacityMbit === v && !speed}
            disabled={busy}
            onPress={() => {
              setSpeed('');
              onSave([`capacity=${v}`]);
            }}
          />
        ))}
      </View>
      <View style={styles.inputRow}>
        <TextInput
          value={speed}
          onChangeText={setSpeed}
          placeholder={tr('Своя, Мбит/с', 'Custom, Mbit/s')}
          placeholderTextColor={theme.textSecondary}
          keyboardType="number-pad"
          style={[styles.input, { backgroundColor: theme.backgroundSelected, color: theme.text }]}
        />
        <SaveButton
          disabled={busy || !(Number(speed) > 0)}
          onPress={() => onSave([`capacity=${Number(speed)}`])}
        />
      </View>
      <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
        {tr(
          'Нужна для алерта «Канал забит»: он сравнивает скорость с этим значением.',
          'Used by the link saturation alert: it compares the speed with this value.',
        )}
      </ThemedText>

      {status.ifaces.length > 1 && (
        <>
          <ThemedText style={styles.label}>{tr('Интерфейс', 'Interface')}</ThemedText>
          <View style={styles.chips}>
            <Chip
              label={tr('Авто', 'Auto')}
              active={!cfg.iface}
              disabled={busy}
              onPress={() => onSave(['iface=auto'])}
            />
            {status.ifaces.map((n) => (
              <Chip
                key={n}
                label={n}
                active={cfg.iface === n}
                disabled={busy}
                onPress={() => onSave([`iface=${n}`])}
              />
            ))}
          </View>
        </>
      )}

      <Pressable disabled={busy} onPress={onReset} style={styles.reset}>
        <ThemedText style={[styles.sub, { color: theme.danger }]}>
          {tr('Обнулить счётчик периода', 'Reset period counter')}
        </ThemedText>
      </Pressable>
    </View>
  );
}

function Chip({
  label,
  active,
  disabled,
  onPress,
}: {
  label: string;
  active: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      disabled={disabled || active}
      onPress={onPress}
      style={[styles.chip, { backgroundColor: active ? theme.accent : theme.backgroundSelected }]}>
      <ThemedText style={[styles.chipText, { color: active ? '#fff' : theme.text }]}>
        {label}
      </ThemedText>
    </Pressable>
  );
}

function SaveButton({ disabled, onPress }: { disabled: boolean; onPress: () => void }) {
  const theme = useTheme();
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      style={[styles.save, { backgroundColor: theme.accent, opacity: disabled ? 0.4 : 1 }]}>
      <ThemedText style={styles.saveText}>{tr('Сохранить', 'Save')}</ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginVertical: 16 },
  skeleton: { gap: 10, marginVertical: 8 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  head: { flexDirection: 'row', alignItems: 'flex-start', gap: 12 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  big: { fontSize: 28, lineHeight: 34, fontWeight: '700', fontVariant: ['tabular-nums'] },
  of: { fontSize: 17, lineHeight: 22, fontWeight: '500' },
  gear: { width: 32, height: 32, borderRadius: 16, alignItems: 'center', justifyContent: 'center' },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 4 },
  sub: { fontSize: 13, lineHeight: 18 },
  small: { fontSize: 12, lineHeight: 16 },
  number: { fontVariant: ['tabular-nums'] },
  fact: { flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 3 },
  factText: { fontSize: 15, lineHeight: 20 },
  dim: { opacity: 0.5 },
  days: { gap: 4, marginTop: 4 },
  dayHead: { flexDirection: 'row', alignItems: 'baseline', justifyContent: 'space-between' },
  dayName: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  bars: { flexDirection: 'row', alignItems: 'flex-end', height: 60 },
  barCol: { flex: 1, height: '100%', justifyContent: 'flex-end', paddingHorizontal: 1.5 },
  bar: { borderRadius: 2 },
  settings: { gap: 8, borderTopWidth: StyleSheet.hairlineWidth, paddingTop: 12, marginTop: 4 },
  label: { fontSize: 14, lineHeight: 19, fontWeight: '600', marginTop: 4 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 6 },
  chip: { height: 32, paddingHorizontal: 12, borderRadius: 9, justifyContent: 'center' },
  chipText: { fontSize: 13, lineHeight: 17, fontWeight: '600' },
  inputRow: { flexDirection: 'row', gap: 8 },
  input: { flex: 1, height: 38, borderRadius: 10, paddingHorizontal: 12, fontSize: 15 },
  save: { height: 38, paddingHorizontal: 14, borderRadius: 10, justifyContent: 'center' },
  saveText: { color: '#fff', fontSize: 14, lineHeight: 18, fontWeight: '600' },
  reset: { alignSelf: 'flex-start', paddingVertical: 6 },
});
