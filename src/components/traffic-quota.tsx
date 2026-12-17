import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useTheme } from '@/hooks/use-theme';
import { agentAtLeast, useAgentQuery, type AgentVersion } from '@/lib/agent';
import { useLevelColor } from '@/lib/levels';

type DayTotal = { date: string; rx: number; tx: number };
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
  [0, 'Без лимита'],
  [1000, '1 ТБ'],
  [2000, '2 ТБ'],
  [5000, '5 ТБ'],
  [10000, '10 ТБ'],
];
const SPEEDS: [number, string][] = [
  [0, 'Не знаю'],
  [100, '100 Мбит'],
  [1000, '1 Гбит'],
  [10000, '10 Гбит'],
];

/** Decimal units, as hosters count: 1 ГБ = 10^9 байт. */
export function formatTraffic(bytes: number) {
  if (bytes >= 1e12) return `${(bytes / 1e12).toFixed(2).replace('.', ',')} ТБ`;
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(bytes >= 1e11 ? 0 : 1).replace('.', ',')} ГБ`;
  if (bytes >= 1e6) return `${Math.round(bytes / 1e6)} МБ`;
  return `${Math.round(bytes / 1e3)} КБ`;
}

const dateLabel = (iso: string) =>
  new Date(`${iso}T00:00:00`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });

const daysBetween = (a: string, b: string) =>
  Math.round((new Date(`${b}T00:00:00`).getTime() - new Date(`${a}T00:00:00`).getTime()) / 864e5);

/** YYYY-MM-DD in the phone's time zone. */
const localDate = (ms: number) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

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

  if (version.error) return null;
  if (version.data && !supported) {
    return (
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <ThemedText style={styles.title}>Лимит трафика</ThemedText>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
          Учёт трафика по месяцам, лимит тарифа и алерты, когда канал забит, работают с агентом
          0.2.4 или новее. Обновить агент можно на дашборде сервера.
        </ThemedText>
      </View>
    );
  }
  const s = q.data;
  if (!s) {
    return q.error ? (
      <ThemedText style={[styles.sub, { color: theme.danger }]}>{q.error.message}</ThemedText>
    ) : (
      <ActivityIndicator style={styles.loader} />
    );
  }

  const cfg = s.config;
  // When the data was fetched; keeps render pure.
  const now = q.updatedAt ?? s.since;
  const pct = s.quotaBytes > 0 ? (s.used / s.quotaBytes) * 100 : null;
  const elapsed = Math.max(1, daysBetween(s.periodStart, localDate(now)) + 1);
  const total = Math.max(elapsed, daysBetween(s.periodStart, s.periodEnd));
  const startedLate = s.since > new Date(`${s.periodStart}T00:00:00`).getTime() + 864e5;
  const countedDays = startedLate ? Math.max(1, (now - s.since) / 864e5) : elapsed;
  const forecast = (s.used / countedDays) * total;
  const color = pct == null ? theme.accent : levelColor(pct);
  const recent = s.days.slice(-14);
  const maxDay = Math.max(1, ...recent.map((d) => countBytes(cfg.count, d)));

  const save = (args: string[]) => run(['traffic', 'set', ...args], { onDone: q.refresh });

  return (
    <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
      <View style={styles.head}>
        <View style={styles.flex}>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {`С ${dateLabel(s.periodStart)} по ${dateLabel(s.periodEnd)} · ${s.iface}`}
          </ThemedText>
          <ThemedText style={styles.big}>
            {formatTraffic(s.used)}
            {s.quotaBytes > 0 && (
              <ThemedText style={[styles.of, { color: theme.textSecondary }]}>
                {` из ${formatTraffic(s.quotaBytes)}`}
              </ThemedText>
            )}
          </ThemedText>
        </View>
        <Pressable
          hitSlop={8}
          onPress={() => setEditing((v) => !v)}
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

      <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
        {pct != null
          ? `${Math.round(pct)}% лимита · прогноз к концу периода ~${formatTraffic(forecast)}${forecast > s.quotaBytes ? ' — превысит лимит' : ''}`
          : `Лимит не задан · прогноз к концу периода ~${formatTraffic(forecast)}`}
        {cfg.count !== 'both'
          ? ` · считается только ${cfg.count === 'out' ? 'исходящий' : 'входящий'}`
          : ''}
      </ThemedText>
      {pct == null && !editing && (
        <Pressable onPress={() => setEditing(true)} hitSlop={6}>
          <ThemedText style={[styles.sub, { color: theme.accent }]}>
            Указать лимит тарифа и скорость порта
          </ThemedText>
        </Pressable>
      )}
      {startedLate && (
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {`Учёт идёт с ${new Date(s.since).toLocaleDateString('ru-RU')}: что было раньше, агент не видел.`}
        </ThemedText>
      )}
      {!s.counting && (
        <ThemedText style={[styles.small, { color: theme.warning }]}>
          Демон агента не запущен — трафик сейчас не считается.
        </ThemedText>
      )}

      {/* Last 14 days */}
      {recent.length > 1 && (
        <View style={styles.bars}>
          {recent.map((d) => {
            const v = countBytes(cfg.count, d);
            return (
              <View key={d.date} style={styles.barCol}>
                <View
                  style={[
                    styles.bar,
                    {
                      height: Math.max(2, (v / maxDay) * 44),
                      backgroundColor: theme.accent,
                      opacity: d === recent[recent.length - 1] ? 1 : 0.55,
                    },
                  ]}
                />
              </View>
            );
          })}
        </View>
      )}
      {recent.length > 1 && (
        <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
          {`По дням, ${recent.length} дн. · сегодня ${formatTraffic(countBytes(cfg.count, recent[recent.length - 1]))}`}
          {s.prevStart ? ` · прошлый период ${formatTraffic(s.prevUsed)}` : ''}
        </ThemedText>
      )}

      {editing && (
        <Settings
          status={s}
          busy={!!busy}
          onSave={save}
          onReset={() =>
            run(['traffic', 'reset'], {
              confirm: [
                'Обнулить счётчик?',
                'Трафик текущего периода начнёт считаться с нуля. Удобно, чтобы сверить счётчик с панелью хостера.',
              ],
              onDone: q.refresh,
            })
          }
        />
      )}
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
      <ThemedText style={styles.label}>Лимит тарифа в месяц</ThemedText>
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
          placeholder="Свой лимит, ГБ"
          placeholderTextColor={theme.textSecondary}
          keyboardType="decimal-pad"
          style={[styles.input, { backgroundColor: theme.backgroundSelected, color: theme.text }]}
        />
        <SaveButton
          disabled={busy || !(Number(quota.replace(',', '.')) > 0)}
          onPress={() => onSave([`quota=${Number(quota.replace(',', '.'))}`])}
        />
      </View>

      <ThemedText style={styles.label}>Что считает хостер</ThemedText>
      <SegmentedControl
        value={cfg.count}
        onChange={(v) => onSave([`count=${v}`])}
        options={[
          { value: 'both', label: 'Всё' },
          { value: 'out', label: 'Исходящий' },
          { value: 'in', label: 'Входящий' },
        ]}
      />

      <ThemedText style={styles.label}>День сброса счётчика</ThemedText>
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
        Обычно это день оплаты тарифа. Сейчас период с {dateLabel(status.periodStart)}.
      </ThemedText>

      <ThemedText style={styles.label}>Скорость порта</ThemedText>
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
          placeholder="Своя, Мбит/с"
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
        Нужна для алерта «Канал забит»: он сравнивает скорость с этим значением.
      </ThemedText>

      {status.ifaces.length > 1 && (
        <>
          <ThemedText style={styles.label}>Интерфейс</ThemedText>
          <View style={styles.chips}>
            <Chip
              label="Авто"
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
          Обнулить счётчик периода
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
      <ThemedText style={styles.saveText}>Сохранить</ThemedText>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginVertical: 16 },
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
  bars: { flexDirection: 'row', alignItems: 'flex-end', gap: 3, height: 46, marginTop: 4 },
  barCol: { flex: 1, justifyContent: 'flex-end' },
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
