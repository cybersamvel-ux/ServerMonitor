import * as Haptics from 'expo-haptics';
import { useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState, type ReactNode } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { InfoRow, ListSection } from '@/components/grouped-list';
import { JobLog } from '@/components/job-log';
import { Screen } from '@/components/screen';
import { Skeleton, SkeletonSection } from '@/components/skeleton';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { logged } from '@/lib/action-log';
import { showSheet } from '@/lib/action-sheet';
import { runAgent, runShell, useAgentQuery } from '@/lib/agent';
import { supports, unsupportedText } from '@/lib/capabilities';
import { pl, tr } from '@/lib/i18n';
import type { JobProgress } from '@/lib/jobs';
import { useLevelColor } from '@/lib/levels';
import { formatBytes, percent } from '@/lib/metrics';
import { refreshServer } from '@/lib/monitor';
import { useServerPlatform } from '@/lib/platform';
import { usePrivacy } from '@/lib/privacy';
import { useBusyState, useTaskState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import {
  canEmpty,
  canTurnOff,
  createScript,
  DISK_RESERVE,
  emptyScript,
  enableScript,
  NO_SWAP_FILE_FS,
  parseSwapInfo,
  recommendedGb,
  removeScript,
  resizeScript,
  runSwapJob,
  safeSwapPath,
  SWAP_SCAN,
  swapBusy,
  swappinessCommand,
  type IdleSwap,
  type SwapDevice,
  type SwapInfo,
} from '@/lib/swap';
import {
  SWAP_BOOT_COMMAND,
  parseSwapBoot,
  swapBootFixCommand,
  swapBootOk,
  swapBootProblems,
} from '@/lib/swap-boot';

const MB = 1024 ** 2;
const GB = 1024 ** 3;
const SIZES = [1, 2, 4, 8]; // GB

const parseInfo = (r: { stdout: string }) => parseSwapInfo(r.stdout);
const parseBoot = (r: { stdout: string }) => parseSwapBoot(r.stdout);

/** What the agent's demo answers, shown in the demo server. */
type DemoSwap = {
  total: number;
  used: number;
  swappiness: number;
  devices: { path: string; size: number; used: number }[];
};
const demoInfo = (d: DemoSwap): SwapInfo => ({
  ram: { total: 4 * GB, available: 2.4 * GB },
  total: d.total,
  used: d.used,
  swappiness: d.swappiness,
  devices: d.devices.map((x) => ({ path: x.path, size: x.size, used: x.used, kind: 'file' })),
  idle: [],
  rate: null,
  oomKills: 0,
  disk: { free: 40 * GB, fs: 'ext4' },
  container: '',
  top: [],
});

const SWAPPINESS = [
  { value: 10, hint: tr('для серверов', 'servers') },
  { value: 30, hint: tr('умеренно', 'moderate') },
  { value: 60, hint: tr('по умолчанию', 'default') },
];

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

/** The state in one or two sentences: what it means, not just how full it is. */
function verdictOf(s: SwapInfo, pct: number) {
  if (s.total === 0)
    return s.ram.total && s.ram.total <= 2 * GB
      ? tr(
          'На сервере мало памяти: если её не хватит, система завершит какой-нибудь процесс. Рекомендуем включить swap.',
          'The server is low on memory: if it runs out, the system will kill some process. We recommend turning swap on.',
        )
      : tr(
          'Если память закончится, система завершит самый тяжёлый процесс.',
          'If memory runs out, the system will kill the heaviest process.',
        );
  if (swapBusy(s))
    return tr(
      'Памяти не хватает прямо сейчас: данные ходят между памятью и диском, и сервер тормозит. Поможет больше оперативной памяти или меньше программ.',
      'Memory is short right now: data keeps moving between memory and disk, which slows the server down. More RAM or fewer programs will help.',
    );
  if (pct >= 90)
    return tr(
      'Swap почти заполнен. Когда он закончится, система начнёт завершать процессы: увеличьте swap или память.',
      'Swap is almost full. Once it runs out, the system will start killing processes: add swap or memory.',
    );
  if (pct >= 50)
    return tr(
      'Swap заполнен больше чем наполовину, но сейчас почти не используется: в нём данные, к которым давно не обращались.',
      'Swap is more than half full but barely used right now: it holds data nobody has touched for a while.',
    );
  return s.used >= MB
    ? tr(
        'Всё в порядке: в swap лежит немного редко используемых данных.',
        'All good: swap holds a little rarely used data.',
      )
    : tr(
        'Всё в порядке: swap не используется, памяти хватает.',
        'All good: swap is unused, memory is sufficient.',
      );
}

const kindText = (kind: SwapDevice['kind']) =>
  kind === 'zram'
    ? tr('сжатая память', 'compressed memory')
    : kind === 'partition'
      ? tr('раздел диска', 'disk partition')
      : tr('файл', 'file');

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const gbText = (gb: number) => `${String(gb).replace('.', tr(',', '.'))} ${tr('ГБ', 'GB')}`;
const ofText = (a: number, b: number) => `${formatBytes(a)} ${tr('из', 'of')} ${formatBytes(b)}`;

export default function SwapScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const privacy = usePrivacy();
  const levelColor = useLevelColor();
  const platform = useServerPlatform(id);
  const demo = getServer(id)?.host === 'demo';
  const unsupported = !demo && !!platform && !supports(platform, 'swap');
  const skip = demo || unsupported;

  const live = useShellQuery(id, skip ? null : SWAP_SCAN, parseInfo, {
    root: true,
    pollMs: 10_000,
  });
  const demoQ = useAgentQuery<DemoSwap>(demo ? id : undefined, ['swap', 'status']);
  // Will it all still be there after a reboot?
  const boot = useShellQuery(id, skip ? null : SWAP_BOOT_COMMAND, parseBoot, { root: true });
  const q = demo ? demoQ : live;
  const s: SwapInfo | null = demo ? demoQ.data && demoInfo(demoQ.data) : live.data;

  const [busy, setBusy] = useBusyState<string | null>(null, 'swap');
  const [job, setJob] = useTaskState<JobProgress | null>('job', null);
  const [sizeChoice, setSize] = useState<number | null>(null);
  const [sizeText, setSizeText] = useState('');
  const [sizeOpen, setSizeOpen] = useState(false);
  /** The swap file being resized: the size card works on it. */
  const [resizing, setResizing] = useState<string | null>(null);
  const [custom, setCustom] = useState('');
  const [customOpen, setCustomOpen] = useState(false);

  const reload = () => {
    q.refresh();
    boot.refresh();
  };

  /** One action at a time; a failure is told, the screen reloads either way. */
  const act = async (name: string, work: () => Promise<unknown>) => {
    if (busy) return false;
    setBusy(name);
    setJob(null);
    try {
      await work();
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success).catch(() => {});
      return true;
    } catch (e) {
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error).catch(() => {});
      notify(tr('Не получилось', 'Didn’t work'), privacy.text(errorText(e)));
      return false;
    } finally {
      setBusy(null);
      setJob(null);
      reload();
      refreshServer(id);
    }
  };

  const runTask = (name: string, title: string, script: () => string, demoArgs?: string[]) =>
    act(name, async () => {
      const srv = getServer(id);
      if (!srv) return;
      if (!demo) await runSwapJob(srv, title, script(), setJob);
      else if (demoArgs) await runAgent(srv, demoArgs, { root: true });
    });

  /** Makes the current state the boot state; `only` swappiness after changing just that. */
  const keepAtBoot = async (only?: 'swappiness') => {
    const srv = getServer(id);
    if (!srv) return;
    const found = parseSwapBoot((await runShell(srv, SWAP_BOOT_COMMAND, { root: true })).stdout);
    const b = found && only ? { ...found, notInFstab: [], openrcSwapOff: false } : found;
    if (!b || swapBootOk(b)) return;
    const r = await runShell(srv, swapBootFixCommand(b), { root: true });
    if (!r.stdout.includes('__OK__'))
      throw new Error(
        (r.stderr || r.stdout).trim().split('\n').slice(-3).join('\n') ||
          tr('Не удалось сохранить для перезагрузки', 'Could not save it for the next boot'),
      );
  };

  const fixBoot = () =>
    act('boot', async () => {
      const srv = getServer(id);
      if (srv)
        await logged(srv, tr('Swap: сохранён для перезагрузки', 'Swap: kept across reboots'), () =>
          keepAtBoot(),
        );
    });

  const setSwappiness = async (v: number) => {
    const ok = await act('swappiness', async () => {
      const srv = getServer(id);
      if (!srv) return;
      if (demo) {
        await runAgent(srv, ['swap', 'swappiness', String(v)], { root: true });
        return;
      }
      await logged(srv, `Swappiness ${v}`, async () => {
        const r = await runShell(srv, swappinessCommand(v), { root: true });
        if (!r.stdout.includes('__OK__'))
          throw new Error(
            r.stderr.trim() || tr('Сервер не принял значение', 'The server refused the value'),
          );
        await keepAtBoot('swappiness');
      });
    });
    if (!ok) return;
    setCustom('');
    setCustomOpen(false);
  };

  const rec = s?.ram.total ? recommendedGb(s.ram.total, SIZES) : 2;
  const typed = Number(sizeText.replace(',', '.'));
  const typedOk = sizeText !== '' && typed >= 0.1 && typed <= 64;
  const size = sizeOpen ? (typedOk ? typed : null) : (sizeChoice ?? rec);
  const resized = resizing ? s?.devices.find((d) => d.path === resizing) : undefined;
  // The old file's space comes back when it is replaced.
  const room = s?.disk ? s.disk.free + (resized?.size ?? 0) : null;
  const fits = (gb: number) => room == null || gb * GB + DISK_RESERVE <= room;

  const closeSize = () => {
    setResizing(null);
    setSize(null);
    setSizeOpen(false);
    setSizeText('');
  };

  const applySize = async () => {
    if (!size) return;
    const mb = Math.round(size * 1024);
    const demoArgs = ['swap', 'create', String(mb)];
    const ok = resized
      ? (await confirmAction(
          tr(`Сделать swap ${gbText(size)}?`, `Make swap ${gbText(size)}?`),
          tr(
            `Сейчас ${formatBytes(resized.size)}. Сначала включится новый файл, потом удалится старый. Если на диске нет места для двух, старый удалится первым и swap ненадолго выключится.`,
            `Now ${formatBytes(resized.size)}. The new file is turned on first, then the old one is deleted. If the disk can’t hold both, the old one goes first and swap is off for a moment.`,
          ),
          tr('Изменить', 'Resize'),
          false,
        )) &&
        (await runTask(
          'size',
          tr(`Swap: размер ${gbText(size)}`, `Swap: resize to ${gbText(size)}`),
          () => resizeScript(resized.path, mb),
          demoArgs,
        ))
      : (await confirmAction(
          tr(`Создать swap ${gbText(size)}?`, `Create ${gbText(size)} of swap?`),
          tr(
            `Файл займёт ${gbText(size)} на диске. Обычно это секунды, на некоторых дисках до нескольких минут.`,
            `The file takes ${gbText(size)} of disk. Usually seconds, on some disks up to a few minutes.`,
          ),
          tr('Создать', 'Create'),
          false,
        )) &&
        (await runTask(
          'size',
          tr(`Swap: создать ${gbText(size)}`, `Swap: create ${gbText(size)}`),
          () => createScript(mb),
          demoArgs,
        ));
    if (ok) closeSize();
  };

  const remove = async (path: string, used: number) => {
    if (
      !(await confirmAction(
        tr('Удалить swap-файл?', 'Delete the swap file?'),
        `${privacy.text(path)}\n\n${
          used >= MB
            ? tr(
                `${formatBytes(used)} из него вернутся в оперативную память, это может занять несколько минут.`,
                `${formatBytes(used)} from it will go back to RAM, which can take a few minutes.`,
              )
            : tr(
                'Файл отключится и удалится вместе с записью в fstab.',
                'The file will be turned off and deleted along with its fstab entry.',
              )
        }`,
        tr('Удалить', 'Delete'),
      ))
    )
      return;
    await runTask(
      'remove',
      tr(`Swap: удалить ${path}`, `Swap: delete ${path}`),
      () => removeScript(path),
      ['swap', 'remove'],
    );
  };

  const fileMenu = (d: SwapDevice) =>
    showSheet(privacy.text(d.path), undefined, [
      {
        text: tr('Изменить размер', 'Resize'),
        run: () => {
          closeSize();
          setResizing(d.path);
        },
      },
      {
        text: tr('Удалить', 'Delete'),
        destructive: true,
        run: () => {
          if (!s || canTurnOff(s, d)) void remove(d.path, d.used);
          else
            notify(
              tr('Сейчас удалить нельзя', 'Can’t delete it now'),
              tr(
                `В файле ${formatBytes(d.used)}, а в памяти для них нет места: система начала бы завершать процессы. Освободите память или добавьте другой swap.`,
                `The file holds ${formatBytes(d.used)} and memory has no room for it: the system would start killing processes. Free some memory or add another swap.`,
              ),
            );
        },
      },
    ]);

  const idleMenu = (d: IdleSwap) =>
    showSheet(
      privacy.text(d.path),
      tr('Этот swap есть на сервере, но выключен.', 'This swap is on the server but turned off.'),
      [
        {
          text: tr('Включить', 'Turn on'),
          run: () =>
            void runTask('enable', tr(`Swap: включить ${d.path}`, `Swap: turn on ${d.path}`), () =>
              enableScript(d),
            ),
        },
        ...(d.kind === 'file' && safeSwapPath(d.path)
          ? [
              {
                text: tr('Удалить файл', 'Delete the file'),
                destructive: true,
                run: () => void remove(d.path, 0),
              },
            ]
          : []),
      ],
    );

  const empty = async () => {
    if (
      !s ||
      !(await confirmAction(
        tr('Вернуть данные в память?', 'Move the data back to memory?'),
        tr(
          `${formatBytes(s.used)} из swap вернутся в оперативную память, там свободно ${formatBytes(s.ram.available)}. На это время swap выключится, обычно на несколько секунд или минут.`,
          `${formatBytes(s.used)} will go back to RAM, where ${formatBytes(s.ram.available)} is free. Swap is off meanwhile, usually for seconds or minutes.`,
        ),
        tr('Вернуть', 'Move'),
        false,
      ))
    )
      return;
    await runTask(
      'empty',
      tr('Swap: вернуть данные в память', 'Swap: back to memory'),
      emptyScript,
    );
  };

  if (unsupported)
    return (
      <Screen>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
          {unsupportedText(platform)}
        </ThemedText>
      </Screen>
    );

  const pct = s && s.total > 0 ? percent(s.used, s.total) : 0;
  const ramUsed = s ? s.ram.total - s.ram.available : 0;
  const ramPct = s?.ram.total ? percent(ramUsed, s.ram.total) : 0;
  const short = !!s && swapBusy(s);
  const color = short ? theme.danger : levelColor(pct);
  const hasFile = !!s?.devices.some((d) => d.kind === 'file');
  const noFileFs = !!s?.disk && NO_SWAP_FILE_FS.test(s.disk.fs);
  const showSize = !!s && !s.container && !noFileFs && (!!resized || (!hasFile && !s.idle.length));
  const customVal = Number(custom);
  const customValid = /^\d+$/.test(custom) && customVal <= 100;
  const customOn = !!s && (customOpen || !SWAPPINESS.some((o) => o.value === s.swappiness));
  const bootOk = !!boot.data && swapBootOk(boot.data);

  return (
    <Screen skeleton={false} refreshing={q.loading && !!s} onRefresh={reload}>
      <ErrorText error={q.error && privacy.text(errorText(q.error))} />
      {q.loading && !s && <Waiting />}
      {busy && job && <JobLog title={tr('Меняю swap', 'Changing swap')} job={job} running />}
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
              <Meter label="Swap" value={ofText(s.used, s.total)} pct={pct} color={color} />
            )}
            {s.ram.total > 0 && (
              <Meter
                label={tr('Оперативная память', 'RAM')}
                value={ofText(ramUsed, s.ram.total)}
                pct={ramPct}
                color={levelColor(ramPct)}
              />
            )}
            <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
              {s.container
                ? tr(
                    `Это контейнер (${s.container}): swap и swappiness задаются на хосте, отсюда их не изменить.`,
                    `This is a container (${s.container}): swap and swappiness are set on the host and can’t be changed from here.`,
                  )
                : verdictOf(s, pct)}
            </ThemedText>
            {s.rate && s.total > 0 && s.rate.in + s.rate.out > 0 && (
              <ThemedText
                style={[styles.sub, { color: short ? theme.danger : theme.textSecondary }]}>
                {tr(
                  `Сейчас: в swap ${formatBytes(s.rate.out)}/с, обратно ${formatBytes(s.rate.in)}/с`,
                  `Now: ${formatBytes(s.rate.out)}/s into swap, ${formatBytes(s.rate.in)}/s back`,
                )}
              </ThemedText>
            )}
            {s.oomKills > 0 && (
              <ThemedText style={[styles.sub, { color: theme.warning }]}>
                {`${tr('С последней перезагрузки система завершила', 'Since the last boot the system killed')} ${s.oomKills} ${pl(s.oomKills, 'процесс', 'процесса', 'процессов', 'process', 'processes')} ${tr('из-за нехватки памяти', 'for lack of memory')}`}
              </ThemedText>
            )}
          </View>

          {/* After a reboot */}
          {boot.data && !s.container && (!bootOk || s.devices.some((d) => d.kind !== 'zram')) && (
            <View
              style={[styles.card, styles.bootCard, { backgroundColor: theme.backgroundElement }]}>
              <View style={styles.bootHead}>
                <SymbolView
                  name={
                    bootOk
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
                  tintColor={bootOk ? theme.success : theme.warning}
                />
                <ThemedText style={[styles.flex, styles.bootTitle]}>
                  {bootOk
                    ? tr('После перезагрузки всё сохранится', 'Everything survives a reboot')
                    : tr('После перезагрузки сбросится', 'Lost on reboot')}
                </ThemedText>
              </View>
              {!bootOk && (
                <>
                  {swapBootProblems(boot.data).map((t) => (
                    <ThemedText key={t} style={[styles.sub, { color: theme.textSecondary }]}>
                      • {privacy.text(t)}
                    </ThemedText>
                  ))}
                  <Button
                    title={tr('Сохранить как есть сейчас', 'Keep it as it is now')}
                    loading={busy === 'boot'}
                    disabled={!!busy}
                    onPress={() => void fixBoot()}
                  />
                </>
              )}
            </View>
          )}

          {/* Devices */}
          {s.devices.length + s.idle.length > 0 && (
            <ListSection
              header={tr('Где лежит', 'Location')}
              footer={
                s.devices.some((d) => d.kind === 'partition')
                  ? tr(
                      'Раздел диска приложение не меняет. Если его мало, рядом можно добавить swap-файл.',
                      'The app does not change the disk partition. If it is too small, a swap file can be added next to it.',
                    )
                  : undefined
              }
              plain>
              {s.devices.map((d) => (
                <DeviceRow
                  key={d.path}
                  path={privacy.text(d.path)}
                  note={
                    d.stored != null
                      ? tr(
                          `${kindText(d.kind)}, занимает ${formatBytes(d.stored)}`,
                          `${kindText(d.kind)}, takes ${formatBytes(d.stored)}`,
                        )
                      : kindText(d.kind)
                  }
                  value={ofText(d.used, d.size)}
                  onPress={
                    d.kind === 'file' && safeSwapPath(d.path) && !s.container && !busy
                      ? () => fileMenu(d)
                      : undefined
                  }
                />
              ))}
              {s.idle.map((d) => (
                <DeviceRow
                  key={d.path}
                  path={privacy.text(d.path)}
                  note={`${kindText(d.kind)}, ${formatBytes(d.size)}`}
                  value={tr('выключен', 'off')}
                  onPress={busy || s.container ? undefined : () => idleMenu(d)}
                />
              ))}
            </ListSection>
          )}

          {/* Create / resize */}
          {showSize && (
            <View style={styles.section}>
              <ThemedText style={[styles.sectionHeader, { color: theme.textSecondary }]}>
                {resized
                  ? `${tr('НОВЫЙ РАЗМЕР', 'NEW SIZE OF')} ${privacy.text(resized.path)}`
                  : s.total
                    ? tr('ДОБАВИТЬ SWAP-ФАЙЛ', 'ADD SWAP FILE')
                    : tr('ВКЛЮЧИТЬ SWAP', 'TURN ON SWAP')}
              </ThemedText>
              <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
                <View style={styles.sizes}>
                  {SIZES.map((gb) => (
                    <SizeBox
                      key={gb}
                      on={!sizeOpen && size === gb}
                      disabled={!!busy || !fits(gb)}
                      dim={!fits(gb)}
                      hint={gb === rec && s.ram.total > 0 ? tr('рекоменд.', 'advised') : undefined}
                      onPress={() => {
                        setSize(gb);
                        setSizeOpen(false);
                      }}>
                      {gbText(gb)}
                    </SizeBox>
                  ))}
                  <SizeBox on={sizeOpen} disabled={!!busy} onPress={() => setSizeOpen((v) => !v)}>
                    {tr('Своё', 'Custom')}
                  </SizeBox>
                </View>
                {sizeOpen && (
                  <Input
                    value={sizeText}
                    onChangeText={setSizeText}
                    keyboardType="decimal-pad"
                    placeholder={tr('Размер в ГБ, до 64', 'Size in GB, up to 64')}
                  />
                )}
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {size && !fits(size)
                    ? tr(
                        `На диске не хватит места: доступно ${formatBytes(room ?? 0)}, 1 ГБ должен остаться свободным.`,
                        `Not enough disk space: ${formatBytes(room ?? 0)} is available and 1 GB has to stay free.`,
                      )
                    : tr(
                        `Памяти на сервере ${formatBytes(s.ram.total)}${s.disk ? `, на диске свободно ${formatBytes(s.disk.free)}` : ''}. Swap останется включённым после перезагрузки.`,
                        `The server has ${formatBytes(s.ram.total)} of memory${s.disk ? ` and ${formatBytes(s.disk.free)} of free disk` : ''}. Swap stays on after a reboot.`,
                      )}
                </ThemedText>
                <Button
                  title={
                    !size
                      ? tr('Укажите размер', 'Enter a size')
                      : resized
                        ? tr(`Изменить на ${gbText(size)}`, `Resize to ${gbText(size)}`)
                        : tr(`Создать swap ${gbText(size)}`, `Create ${gbText(size)} of swap`)
                  }
                  loading={busy === 'size'}
                  disabled={
                    !!busy ||
                    !size ||
                    !fits(size) ||
                    (!!resized && Math.abs(resized.size - size * GB) < 8 * MB)
                  }
                  onPress={() => void applySize()}
                />
                {resized && !busy && (
                  <Button title={tr('Отмена', 'Cancel')} variant="secondary" onPress={closeSize} />
                )}
              </View>
            </View>
          )}
          {noFileFs && !hasFile && !s.container && (
            <ThemedText style={[styles.sub, styles.center, { color: theme.textSecondary }]}>
              {tr(
                `На файловой системе ${s.disk?.fs} swap-файл не работает, нужен отдельный раздел.`,
                `A swap file does not work on ${s.disk?.fs}, it needs a partition of its own.`,
              )}
            </ThemedText>
          )}

          {/* Who sits in it */}
          {s.used >= 16 * MB && !s.container && (
            <>
              {s.top.length > 0 && (
                <ListSection
                  plain
                  header={tr('Кто в swap', 'What is in swap')}
                  footer={tr(
                    'Это данные, к которым программы давно не обращались.',
                    'This is data the programs have not touched for a while.',
                  )}>
                  {s.top.map((p) => (
                    <InfoRow
                      key={p.name}
                      label={privacy.text(p.name)}
                      value={formatBytes(p.size)}
                    />
                  ))}
                </ListSection>
              )}
              <View style={styles.section}>
                <Button
                  title={tr('Вернуть данные в память', 'Move the data back to memory')}
                  variant="secondary"
                  loading={busy === 'empty'}
                  disabled={!!busy || !canEmpty(s)}
                  onPress={() => void empty()}
                />
                {!canEmpty(s) && (
                  <ThemedText style={[styles.sub, styles.center, { color: theme.textSecondary }]}>
                    {tr(
                      `Сейчас не поместятся: в swap ${formatBytes(s.used)}, в памяти свободно ${formatBytes(s.ram.available)}`,
                      `It won’t fit now: ${formatBytes(s.used)} in swap, ${formatBytes(s.ram.available)} of memory free`,
                    )}
                  </ThemedText>
                )}
              </View>
            </>
          )}

          {/* Swappiness */}
          {s.swappiness != null && !s.container && (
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
                  {busy === 'swappiness' ? (
                    <ActivityIndicator />
                  ) : (
                    <ThemedText style={styles.big}>{s.swappiness}</ThemedText>
                  )}
                </View>
                <View style={styles.sizes}>
                  {SWAPPINESS.map((o) => (
                    <SizeBox
                      key={o.value}
                      on={s.swappiness === o.value}
                      hint={o.hint}
                      disabled={!!busy || s.swappiness === o.value}
                      onPress={() => void setSwappiness(o.value)}>
                      {o.value}
                    </SizeBox>
                  ))}
                  <SizeBox
                    on={customOn}
                    hint="0–100"
                    disabled={!!busy}
                    onPress={() => setCustomOpen((v) => !v)}>
                    {tr('Своё', 'Custom')}
                  </SizeBox>
                </View>
                {customOpen && (
                  <View style={styles.customRow}>
                    <View style={styles.flex}>
                      <Input
                        value={custom}
                        onChangeText={setCustom}
                        keyboardType="number-pad"
                        placeholder={String(s.swappiness)}
                      />
                    </View>
                    <Button
                      title={tr('Применить', 'Apply')}
                      variant="secondary"
                      disabled={!customValid || !!busy}
                      onPress={() => void setSwappiness(customVal)}
                    />
                  </View>
                )}
                <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>
                  {swappinessText(s.swappiness)}
                </ThemedText>
              </View>
            </View>
          )}
        </>
      )}
    </Screen>
  );
}

/** A choice in a row of sizes or values. */
function SizeBox({
  on,
  hint,
  disabled,
  dim,
  onPress,
  children,
}: {
  on: boolean;
  hint?: string;
  disabled?: boolean;
  /** Not possible on this server. */
  dim?: boolean;
  onPress: () => void;
  children: ReactNode;
}) {
  const theme = useTheme();
  return (
    <Pressable
      disabled={disabled}
      onPress={onPress}
      style={[
        styles.sizeBox,
        { backgroundColor: on ? theme.accent : theme.backgroundSelected },
        dim && { opacity: 0.35 },
      ]}>
      <ThemedText
        numberOfLines={1}
        adjustsFontSizeToFit
        style={[styles.sizeVal, { color: on ? '#fff' : theme.text }]}>
        {children}
      </ThemedText>
      {hint && (
        <ThemedText
          numberOfLines={1}
          style={[styles.sizeHint, { color: on ? '#fff' : theme.textSecondary }]}>
          {hint}
        </ThemedText>
      )}
    </Pressable>
  );
}

/** One swap file or partition; a tap opens what can be done with it. */
function DeviceRow({
  path,
  note,
  value,
  onPress,
}: {
  path: string;
  note: string;
  value: string;
  onPress?: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      disabled={!onPress}
      onPress={onPress}
      style={({ pressed }) => [
        styles.device,
        pressed && { backgroundColor: theme.backgroundSelected },
      ]}>
      <View style={styles.flex}>
        <ThemedText style={styles.devicePath} numberOfLines={1} ellipsizeMode="middle">
          {path}
        </ThemedText>
        <ThemedText style={[styles.sub, { color: theme.textSecondary }]}>{note}</ThemedText>
      </View>
      <ThemedText style={[styles.sub, styles.nums, { color: theme.textSecondary }]}>
        {value}
      </ThemedText>
      {onPress && (
        <SymbolView
          name={{ ios: 'ellipsis', android: 'more_horiz', web: 'more_horiz' }}
          size={18}
          tintColor={theme.accent}
        />
      )}
    </Pressable>
  );
}

/** The screen while the server is asked: shaped like the usage card and the lists below. */
function Waiting() {
  const theme = useTheme();
  return (
    <>
      <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
        <View style={styles.head}>
          <Skeleton width={40} height={40} radius={10} />
          <View style={[styles.flex, styles.meter]}>
            <Skeleton width="45%" height={17} />
            <Skeleton width="60%" height={12} />
          </View>
        </View>
        {[0, 1].map((i) => (
          <View key={i} style={styles.meter}>
            <Skeleton width={i ? '50%' : '30%'} height={14} style={styles.waitLine} />
            <Skeleton height={8} radius={4} />
          </View>
        ))}
        <Skeleton width="85%" height={12} style={styles.waitLine} />
      </View>
      <SkeletonSection rows={1} icon={false} />
      <SkeletonSection rows={2} icon={false} />
    </>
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
  bootTitle: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  flex: { flex: 1 },
  center: { textAlign: 'center', paddingHorizontal: 16 },
  nums: { fontVariant: ['tabular-nums'] },
  waitLine: { marginVertical: 3 },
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
  device: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 16,
    paddingVertical: 10,
    minHeight: 56,
  },
  devicePath: { fontSize: 16, lineHeight: 21 },
  section: { gap: 6 },
  sectionHeader: { fontSize: 13, lineHeight: 18, marginLeft: 16 },
  sizes: { flexDirection: 'row', gap: 8 },
  sizeBox: {
    flex: 1,
    borderRadius: 12,
    paddingVertical: 10,
    paddingHorizontal: 4,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: 56,
  },
  sizeVal: { fontSize: 16, lineHeight: 21, fontWeight: '700' },
  sizeHint: { fontSize: 10, lineHeight: 13 },
  customRow: { flexDirection: 'row', gap: 10, alignItems: 'center' },
});
