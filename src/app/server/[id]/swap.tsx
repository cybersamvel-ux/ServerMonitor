import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import { ActivityIndicator, Alert, Pressable, StyleSheet, TextInput, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { logged } from '@/lib/action-log';
import { runShell, useAgentQuery } from '@/lib/agent';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  SWAP_BOOT_COMMAND,
  parseSwapBoot,
  swapBootFixCommand,
  swapBootOk,
  swapBootProblems,
} from '@/lib/swap-boot';
import { tr } from '@/lib/i18n';
import { useLevelColor } from '@/lib/levels';
import { formatBytes, percent } from '@/lib/metrics';
import { useServerMonitor } from '@/lib/monitor';
import { useBusyState } from '@/lib/refresh-tracker';

type Swap = {
  total: number;
  used: number;
  swappiness: number;
  devices: { path: string; type: string; size: number; used: number }[];
};

const GB = 1024 ** 3;
const SIZES = [1, 2, 4, 8]; // GB

const SWAPPINESS = [
  { value: 10, label: '10', hint: tr('для серверов', 'servers') },
  { value: 30, label: '30', hint: tr('умеренно', 'moderate') },
  { value: 60, label: '60', hint: tr('по умолчанию', 'default') },
];

/** Common advice: small servers get 2× RAM, mid ones as much as RAM, big ones 4 GB. */
function recommendedGb(ram: number) {
  const g = ram / GB;
  const want = g <= 2 ? g * 2 : g <= 8 ? g : 4;
  return SIZES.reduce((best, s) => (Math.abs(s - want) < Math.abs(best - want) ? s : best), 2);
}

function swappinessText(v: number) {
  if (v <= 10)
    return tr(
      'Ядро почти не трогает swap, пока есть свободная память. Хорошо для серверов.',
      'The kernel barely touches swap while there is free memory. Good for servers.',
    );
  if (v <= 40)
    return tr(
      'Ядро переносит в swap редко используемые данные, когда памяти становится мало.',
      'The kernel moves rarely used data to swap when memory runs low.',
    );
  return tr(
    'Ядро охотно переносит данные в swap даже при свободной памяти. Так настроено по умолчанию, для серверов обычно ставят 10.',
    'The kernel readily moves data to swap even with free memory. This is the default; servers usually use 10.',
  );
}

export default function SwapScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const q = useAgentQuery<Swap>(id, ['swap', 'status'], { pollMs: 10_000 });
  const mon = useServerMonitor(id, 5000);
  const { run, busy } = useAgentAction(id);
  // Will it all still be there after a reboot?
  const boot = useShellQuery(id, SWAP_BOOT_COMMAND, (r) => parseSwapBoot(r.stdout), {
    root: true,
  });
  const [fixing, setFixing] = useBusyState(false, 'fixing');
  /** Makes the current swap and swappiness the boot state; quiet = after our own action. */
  const fixBoot = async (quiet: boolean) => {
    const srv = getServer(id);
    const b = parseSwapBoot(
      (srv && (await runShell(srv, SWAP_BOOT_COMMAND, { root: true })).stdout) || '',
    );
    if (!srv || !b || swapBootOk(b)) {
      boot.refresh();
      return;
    }
    setFixing(true);
    try {
      await logged(
        srv,
        tr('Swap: сохранён для перезагрузки', 'Swap: kept across reboots'),
        async () => {
          const r = await runShell(srv, swapBootFixCommand(b), { root: true });
          if (!r.stdout.includes('__OK__'))
            throw new Error(
              (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n') ||
                tr('Не получилось', 'Failed'),
            );
        },
      );
    } catch (e) {
      if (!quiet)
        Alert.alert(tr('Не получилось', 'Failed'), e instanceof Error ? e.message : String(e));
    } finally {
      setFixing(false);
      boot.refresh();
    }
  };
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
        void fixBoot(true);
      },
    });

  const verdict = !s
    ? ''
    : s.total === 0
      ? ram && ram <= 2 * GB
        ? tr(
            'Swap выключен. На сервере мало памяти: если её не хватит, система завершит какой-нибудь процесс. Рекомендуем включить.',
            'Swap is off. The server is low on memory: if it runs out, the system will kill some process. We recommend turning it on.',
          )
        : tr(
            'Swap выключен. Если память закончится, система завершит самый тяжёлый процесс.',
            'Swap is off. If memory runs out, the system will kill the heaviest process.',
          )
      : pct >= 90
        ? tr(
            'Swap почти заполнен: памяти не хватает, сервер может тормозить. Стоит увеличить swap или память.',
            'Swap is almost full: memory is short and the server may slow down. Consider adding swap or memory.',
          )
        : pct >= 50
          ? tr(
              'Swap активно используется: оперативной памяти мало, часть данных лежит на диске.',
              'Swap is in active use: RAM is short and some data is on disk.',
            )
          : pct > 0
            ? tr(
                'Всё в порядке: в swap лежит немного редко используемых данных.',
                'All good: swap holds a little rarely used data.',
              )
            : tr(
                'Всё в порядке: swap не используется, памяти хватает.',
                'All good: swap is unused, memory is sufficient.',
              );

  return (
    <Screen refreshing={q.loading && !!s} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !s && <ScreenSkeleton card={150} sections={[2, 3]} />}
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
                  {s.total ? `Swap ${formatBytes(s.total)}` : tr('Swap выключен', 'Swap is off')}
                </ThemedText>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {tr('Запасная память на диске', 'Backup memory on disk')}
                </ThemedText>
              </View>
              {s.total > 0 && (
                <ThemedText style={[styles.big, { color }]}>{Math.round(pct)}%</ThemedText>
              )}
            </View>

            {s.total > 0 && (
              <Meter
                label="Swap"
                value={`${formatBytes(s.used)} ${tr('из', 'of')} ${formatBytes(s.total)}`}
                pct={pct}
                color={color}
              />
            )}
            {m && (
              <Meter
                label={tr('Оперативная память', 'RAM')}
                value={`${formatBytes(m.memory.used)} ${tr('из', 'of')} ${formatBytes(m.memory.total)}`}
                pct={ramPct}
                color={ramColor}
              />
            )}
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>{verdict}</ThemedText>
          </View>

          {/* After a reboot */}
          {boot.data && (s.total > 0 || !swapBootOk(boot.data)) && (
            <View
              style={[styles.card, styles.bootCard, { backgroundColor: theme.backgroundElement }]}>
              <View style={styles.bootHead}>
                <SymbolView
                  name={
                    swapBootOk(boot.data)
                      ? {
                          ios: 'checkmark.circle.fill',
                          android: 'check_circle',
                          web: 'check_circle',
                        }
                      : {
                          ios: 'exclamationmark.triangle.fill',
                          android: 'warning',
                          web: 'warning',
                        }
                  }
                  size={18}
                  tintColor={swapBootOk(boot.data) ? theme.success : theme.warning}
                />
                <ThemedText style={styles.bootTitle}>
                  {swapBootOk(boot.data)
                    ? tr('После перезагрузки всё сохранится', 'Everything survives a reboot')
                    : tr('После перезагрузки сбросится', 'Lost on reboot')}
                </ThemedText>
              </View>
              {!swapBootOk(boot.data) && (
                <>
                  {swapBootProblems(boot.data).map((t) => (
                    <ThemedText key={t} style={[styles.sub, { color: theme.textSecondary }]}>
                      • {t}
                    </ThemedText>
                  ))}
                  <Button
                    title={tr('Сохранить как есть сейчас', 'Keep it as it is now')}
                    loading={fixing}
                    disabled={fixing || !!busy}
                    onPress={() => void fixBoot(false)}
                  />
                </>
              )}
            </View>
          )}

          {/* Devices */}
          {s.devices.length > 0 && (
            <ListSection
              header={tr('Где лежит', 'Location')}
              footer={
                s.devices.some((d) => d.path !== '/swapfile')
                  ? tr(
                      'Swap на разделе диска приложение не меняет — им управляют через fstab на сервере.',
                      'The app does not change swap partitions — they are managed via fstab on the server.',
                    )
                  : undefined
              }
              plain>
              {s.devices.map((d) => (
                <InfoRow
                  key={d.path}
                  label={`${d.path} · ${d.type === 'partition' ? tr('раздел', 'partition') : tr('файл', 'file')}`}
                  value={`${formatBytes(d.used)} ${tr('из', 'of')} ${formatBytes(d.size)}`}
                  mono
                />
              ))}
            </ListSection>
          )}

          {/* Create / remove */}
          {swapfile ? (
            <View style={styles.section}>
              <Button
                title={tr('Удалить /swapfile', 'Delete /swapfile')}
                variant="danger"
                loading={busy?.startsWith('swap remove')}
                disabled={!!busy}
                onPress={() =>
                  run(['swap', 'remove'], {
                    confirm: [
                      tr('Удалить swap-файл?', 'Delete the swap file?'),
                      swapfile.used > 0
                        ? tr(
                            `Сейчас в нём ${formatBytes(swapfile.used)}: эти данные вернутся в оперативную память. Если её не хватит, система может завершить процессы.`,
                            `It currently holds ${formatBytes(swapfile.used)}: this data will move back to RAM. If there is not enough, the system may kill processes.`,
                          )
                        : tr(
                            'Файл будет отключён и удалён, запись из fstab тоже.',
                            'The file will be turned off and deleted, along with its fstab entry.',
                          ),
                    ],
                    onDone: () => {
                      q.refresh();
                      boot.refresh();
                    },
                  })
                }
              />
            </View>
          ) : (
            <View style={styles.section}>
              <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
                {s.total
                  ? tr('ДОБАВИТЬ SWAP-ФАЙЛ', 'ADD SWAP FILE')
                  : tr('ВКЛЮЧИТЬ SWAP', 'TURN ON SWAP')}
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
                          {gb} {tr('ГБ', 'GB')}
                        </ThemedText>
                        {gb === rec && ram > 0 && (
                          <ThemedText
                            style={[
                              styles.sizeHint,
                              { color: active ? '#fff' : theme.textSecondary },
                            ]}>
                            {tr('рекоменд.', 'recommended')}
                          </ThemedText>
                        )}
                      </Pressable>
                    );
                  })}
                </View>
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {ram
                    ? tr(
                        `Памяти на сервере ${formatBytes(ram)}`,
                        `Server memory ${formatBytes(ram)}`,
                      )
                    : ''}
                  {diskFree != null
                    ? tr(
                        ` · на диске свободно ${formatBytes(diskFree)}`,
                        ` · ${formatBytes(diskFree)} free on disk`,
                      )
                    : ''}
                  {'. '}
                  {tr(
                    'Будет создан файл /swapfile, swap останется после перезагрузки.',
                    'A /swapfile will be created; swap stays on after a reboot.',
                  )}
                </ThemedText>
                <Button
                  title={tr(`Создать swap ${size} ГБ`, `Create ${size} GB swap`)}
                  loading={busy?.startsWith('swap create')}
                  disabled={!!busy || !fits(size)}
                  onPress={() =>
                    run(['swap', 'create', String(size * 1024)], {
                      confirm: [
                        tr(`Создать swap ${size} ГБ?`, `Create ${size} GB swap?`),
                        tr(
                          `На диске будет занято ${size} ГБ. Создание может занять до минуты.`,
                          `This will use ${size} GB of disk. Creating it may take up to a minute.`,
                        ),
                      ],
                      onDone: () => {
                        q.refresh();
                        void fixBoot(true);
                      },
                    })
                  }
                />
              </View>
            </View>
          )}

          {/* Swappiness */}
          <View style={styles.section}>
            <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
              {tr('КАК ЧАСТО ИСПОЛЬЗОВАТЬ SWAP', 'HOW OFTEN TO USE SWAP')}
            </ThemedText>
            <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
              <View style={styles.head}>
                <View style={styles.flex}>
                  <ThemedText style={styles.label}>Swappiness</ThemedText>
                  <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                    {tr('от 0 (реже) до 100 (чаще)', 'from 0 (less) to 100 (more)')}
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
                          {tr('Своё', 'Custom')}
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
                    title={tr('Применить', 'Apply')}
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
  bootCard: { gap: 8 },
  bootHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bootTitle: { fontSize: 15, fontWeight: '600' },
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
