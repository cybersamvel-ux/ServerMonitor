import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';
import { useLevelColor } from '@/lib/levels';
import { formatBytes, percent } from '@/lib/metrics';
import { useServerMonitor } from '@/lib/monitor';

type Swap = {
  total: number;
  used: number;
  swappiness: number;
  devices: { path: string; type: string; size: number; used: number }[];
};

const GB = 1024 ** 3;
const SIZES = [1, 2, 4, 8]; // GB

const SWAPPINESS = [
  { value: 10, label: '10', hint: 'для серверов' },
  { value: 30, label: '30', hint: 'умеренно' },
  { value: 60, label: '60', hint: 'по умолчанию' },
];

/** Common advice: small servers get 2× RAM, mid ones as much as RAM, big ones 4 GB. */
function recommendedGb(ram: number) {
  const g = ram / GB;
  const want = g <= 2 ? g * 2 : g <= 8 ? g : 4;
  return SIZES.reduce((best, s) => (Math.abs(s - want) < Math.abs(best - want) ? s : best), 2);
}

function swappinessText(v: number) {
  if (v <= 10)
    return 'Ядро почти не трогает swap, пока есть свободная память. Хорошо для серверов.';
  if (v <= 40)
    return 'Ядро переносит в swap редко используемые данные, когда памяти становится мало.';
  return 'Ядро охотно переносит данные в swap даже при свободной памяти. Так настроено по умолчанию, для серверов обычно ставят 10.';
}

export default function SwapScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useAgentQuery<Swap>(id, ['swap', 'status'], { pollMs: 10_000 });
  const mon = useServerMonitor(id, 5000);
  const { run, busy } = useAgentAction(id);
  const [sizeChoice, setSize] = useState<number | null>(null);
  const [custom, setCustom] = useState('');
  const [customOpen, setCustomOpen] = useState(false);

  const s = q.data;
  const m = mon.metrics;
  const ram = m?.memory.total ?? 0;
  const diskFree = m?.disk ? m.disk.total - m.disk.used : null;
  const pct = s && s.total > 0 ? percent(s.used, s.total) : 0;
  const ramPct = m ? percent(m.memory.used, m.memory.total) : 0;
  const levelColor = useLevelColor();
  const color = levelColor(pct);
  const ramColor = levelColor(ramPct);
  const swapfile = s?.devices.find((d) => d.path === '/swapfile');
  const rec = ram ? recommendedGb(ram) : 2;
  const size = sizeChoice ?? rec;
  // Keep at least 2 GB of disk free after creating the file.
  const fits = (gb: number) => diskFree == null || gb * GB + 2 * GB <= diskFree;

  const customVal = Number(custom);
  const customValid =
    custom !== '' && Number.isInteger(customVal) && customVal >= 0 && customVal <= 100;

  const setSwappiness = (v: number) =>
    run(['swap', 'swappiness', String(v)], {
      onDone: () => {
        setCustom('');
        setCustomOpen(false);
        q.refresh();
      },
    });

  const verdict = !s
    ? ''
    : s.total === 0
      ? ram && ram <= 2 * GB
        ? 'Swap выключен. На сервере мало памяти: если её не хватит, система завершит какой-нибудь процесс. Рекомендуем включить.'
        : 'Swap выключен. Если память закончится, система завершит самый тяжёлый процесс.'
      : pct >= 90
        ? 'Swap почти заполнен: памяти не хватает, сервер может тормозить. Стоит увеличить swap или память.'
        : pct >= 50
          ? 'Swap активно используется: оперативной памяти мало, часть данных лежит на диске.'
          : pct > 0
            ? 'Всё в порядке: в swap лежит немного редко используемых данных.'
            : 'Всё в порядке: swap не используется, памяти хватает.';

  return (
    <Screen refreshing={q.loading && !!s} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !s && <ActivityIndicator style={styles.loader} />}
      {s && (
        <>
          {/* Usage */}
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <View style={styles.head}>
              <View
                style={[
                  styles.icon,
                  { backgroundColor: s.total ? '#AF52DE' : theme.textSecondary },
                ]}>
                <SymbolView
                  name={{ ios: 'memorychip.fill', android: 'memory', web: 'memory' }}
                  size={20}
                  tintColor="#fff"
                />
              </View>
              <View style={styles.flex}>
                <ThemedText style={styles.title}>
                  {s.total ? `Swap ${formatBytes(s.total)}` : 'Swap выключен'}
                </ThemedText>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  Запасная память на диске
                </ThemedText>
              </View>
              {s.total > 0 && (
                <ThemedText style={[styles.big, { color }]}>{Math.round(pct)}%</ThemedText>
              )}
            </View>

            {s.total > 0 && (
              <Meter
                label="Swap"
                value={`${formatBytes(s.used)} из ${formatBytes(s.total)}`}
                pct={pct}
                color={color}
              />
            )}
            {m && (
              <Meter
                label="Оперативная память"
                value={`${formatBytes(m.memory.used)} из ${formatBytes(m.memory.total)}`}
                pct={ramPct}
                color={ramColor}
              />
            )}
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>{verdict}</ThemedText>
          </View>

          {/* Devices */}
          {s.devices.length > 0 && (
            <ListSection
              header="Где лежит"
              footer={
                s.devices.some((d) => d.path !== '/swapfile')
                  ? 'Swap на разделе диска приложение не меняет — им управляют через fstab на сервере.'
                  : undefined
              }
              plain>
              {s.devices.map((d) => (
                <InfoRow
                  key={d.path}
                  label={`${d.path} · ${d.type === 'partition' ? 'раздел' : 'файл'}`}
                  value={`${formatBytes(d.used)} из ${formatBytes(d.size)}`}
                  mono
                />
              ))}
            </ListSection>
          )}

          {/* Create / remove */}
          {swapfile ? (
            <View style={styles.section}>
              <Button
                title="Удалить /swapfile"
                variant="danger"
                loading={busy?.startsWith('swap remove')}
                disabled={!!busy}
                onPress={() =>
                  run(['swap', 'remove'], {
                    confirm: [
                      'Удалить swap-файл?',
                      swapfile.used > 0
                        ? `Сейчас в нём ${formatBytes(swapfile.used)}: эти данные вернутся в оперативную память. Если её не хватит, система может завершить процессы.`
                        : 'Файл будет отключён и удалён, запись из fstab тоже.',
                    ],
                    onDone: q.refresh,
                  })
                }
              />
            </View>
          ) : (
            <View style={styles.section}>
              <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
                {s.total ? 'ДОБАВИТЬ SWAP-ФАЙЛ' : 'ВКЛЮЧИТЬ SWAP'}
              </ThemedText>
              <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
                <View style={styles.sizes}>
                  {SIZES.map((gb) => {
                    const active = size === gb;
                    const ok = fits(gb);
                    return (
                      <Pressable
                        key={gb}
                        disabled={!ok}
                        onPress={() => setSize(gb)}
                        style={[
                          styles.sizeBox,
                          {
                            backgroundColor: active ? theme.accent : theme.backgroundSelected,
                            opacity: ok ? 1 : 0.35,
                          },
                        ]}>
                        <ThemedText
                          style={[styles.sizeVal, { color: active ? '#fff' : theme.text }]}>
                          {gb} ГБ
                        </ThemedText>
                        {gb === rec && ram > 0 && (
                          <ThemedText
                            style={[
                              styles.sizeHint,
                              { color: active ? '#fff' : theme.textSecondary },
                            ]}>
                            рекоменд.
                          </ThemedText>
                        )}
                      </Pressable>
                    );
                  })}
                </View>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {ram ? `Памяти на сервере ${formatBytes(ram)}` : ''}
                  {diskFree != null ? ` · на диске свободно ${formatBytes(diskFree)}` : ''}
                  {'. '}Будет создан файл /swapfile, swap останется после перезагрузки.
                </ThemedText>
                <Button
                  title={`Создать swap ${size} ГБ`}
                  loading={busy?.startsWith('swap create')}
                  disabled={!!busy || !fits(size)}
                  onPress={() =>
                    run(['swap', 'create', String(size * 1024)], {
                      confirm: [
                        `Создать swap ${size} ГБ?`,
                        `На диске будет занято ${size} ГБ. Создание может занять до минуты.`,
                      ],
                      onDone: q.refresh,
                    })
                  }
                />
              </View>
            </View>
          )}

          {/* Swappiness */}
          <View style={styles.section}>
            <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
              КАК ЧАСТО ИСПОЛЬЗОВАТЬ SWAP
            </ThemedText>
            <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
              <View style={styles.head}>
                <View style={styles.flex}>
                  <ThemedText style={styles.label}>Swappiness</ThemedText>
                  <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                    от 0 (реже) до 100 (чаще)
                  </ThemedText>
                </View>
                <ThemedText style={styles.big}>{s.swappiness}</ThemedText>
              </View>
              <View style={styles.sizes}>
                {SWAPPINESS.map((o) => {
                  const active = s.swappiness === o.value;
                  return (
                    <Pressable
                      key={o.value}
                      disabled={!!busy || active}
                      onPress={() => setSwappiness(o.value)}
                      style={[
                        styles.sizeBox,
                        { backgroundColor: active ? theme.accent : theme.backgroundSelected },
                      ]}>
                      <ThemedText style={[styles.sizeVal, { color: active ? '#fff' : theme.text }]}>
                        {o.label}
                      </ThemedText>
                      <ThemedText
                        style={[styles.sizeHint, { color: active ? '#fff' : theme.textSecondary }]}>
                        {o.hint}
                      </ThemedText>
                    </Pressable>
                  );
                })}
                <Pressable
                  disabled={!!busy}
                  onPress={() => setCustomOpen((v) => !v)}
                  style={[
                    styles.sizeBox,
                    {
                      backgroundColor:
                        !SWAPPINESS.some((o) => o.value === s.swappiness) || customOpen
                          ? theme.accent
                          : theme.backgroundSelected,
                    },
                  ]}>
                  {(() => {
                    const on = !SWAPPINESS.some((o) => o.value === s.swappiness) || customOpen;
                    return (
                      <>
                        <ThemedText style={[styles.sizeVal, { color: on ? '#fff' : theme.text }]}>
                          Своё
                        </ThemedText>
                        <ThemedText
                          style={[styles.sizeHint, { color: on ? '#fff' : theme.textSecondary }]}>
                          0–100
                        </ThemedText>
                      </>
                    );
                  })()}
                </Pressable>
              </View>
              {customOpen && (
                <View style={styles.customRow}>
                  <TextInput
                    value={custom}
                    onChangeText={setCustom}
                    keyboardType="number-pad"
                    placeholder={String(s.swappiness)}
                    placeholderTextColor={theme.textSecondary}
                    style={[
                      styles.input,
                      { backgroundColor: theme.backgroundSelected, color: theme.text },
                    ]}
                  />
                  <Button
                    title="Применить"
                    variant="secondary"
                    disabled={!customValid || !!busy}
                    onPress={() => setSwappiness(customVal)}
                  />
                </View>
              )}
              <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                {swappinessText(s.swappiness)}
              </ThemedText>
              {busy?.startsWith('swap swappiness') && <ActivityIndicator />}
            </View>
          </View>
        </>
      )}
    </Screen>
  );
}

function Meter({
  label,
  value,
  pct,
  color,
}: {
  label: string;
  value: string;
  pct: number;
  color: string;
}) {
  const theme = useTheme();
  return (
    <View style={styles.meter}>
      <View style={styles.meterHead}>
        <ThemedText style={styles.label}>{label}</ThemedText>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>{value}</ThemedText>
      </View>
      <View style={[styles.track, { backgroundColor: theme.backgroundSelected }]}>
        <View
          style={[
            styles.fill,
            {
              width: `${Math.min(100, Math.max(pct, pct > 0 ? 1.5 : 0))}%`,
              backgroundColor: color,
            },
          ]}
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 14 },
  head: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  icon: { width: 40, height: 40, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  sub: { fontSize: 13, lineHeight: 18 },
  big: { fontSize: 28, lineHeight: 34, fontWeight: '700', fontVariant: ['tabular-nums'] },
  meter: { gap: 6 },
  meterHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'baseline' },
  track: { height: 8, borderRadius: 4, overflow: 'hidden' },
  fill: { height: '100%', borderRadius: 4 },
  section: { gap: 6 },
  sectionHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  sizes: { flexDirection: 'row', gap: 8 },
  sizeBox: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 10,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 56,
  },
  sizeVal: { fontSize: 16, lineHeight: 21, fontWeight: '700' },
  sizeHint: { fontSize: 10, lineHeight: 13 },
  customRow: { flexDirection: 'row', gap: 10, alignItems: 'center' },
  input: { flex: 1, borderRadius: 10, paddingHorizontal: 12, height: 44, fontSize: 16 },
});
