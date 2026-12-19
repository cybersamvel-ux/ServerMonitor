import { router, useLocalSearchParams } from 'expo-router';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { useTheme } from '@/hooks/use-theme';
import {
  HEALTH_COMMAND,
  installSmartmontools,
  isVirtualDisk,
  parseHealth,
  type Drive,
} from '@/lib/disk-health';
import { supports, unsupportedText } from '@/lib/capabilities';
import { useServerPlatform } from '@/lib/platform';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const parse = (r: { stdout: string }) => parseHealth(r.stdout);

function hoursText(h: number) {
  if (h < 48) return tr(`${h} ч`, `${h} h`);
  const d = Math.round(h / 24);
  return d < 730
    ? tr(`${d} дн.`, `${d} d`)
    : tr(`${(d / 365).toFixed(1)} г.`, `${(d / 365).toFixed(1)} yr`);
}

function driveSubtitle(d: Drive) {
  if (d.passed === null && d.temp == null && d.hours == null)
    return tr(
      'SMART недоступен, для виртуального диска это нормально',
      'SMART is unavailable, which is normal for a virtual disk',
    );
  const parts: string[] = [];
  if (d.problems.length) parts.push(d.problems.join('; '));
  else
    parts.push(
      d.passed === false
        ? tr('самопроверка не пройдена', 'self-test failed')
        : tr('исправен', 'healthy'),
    );
  if (d.temp != null) parts.push(`${d.temp} °C`);
  if (d.hours != null)
    parts.push(tr(`наработка ${hoursText(d.hours)}`, `power-on ${hoursText(d.hours)}`));
  if (d.wear != null) parts.push(tr(`износ ${d.wear}%`, `wear ${d.wear}%`));
  return parts.join(' · ');
}

export default function DiskHealthScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const platform = useServerPlatform(id);
  const unsupported = !!platform && !supports(platform, 'disk-health');
  const q = useShellQuery(id, unsupported ? null : HEALTH_COMMAND, parse, { root: true });
  const [installing, setInstalling] = useBusyState(false, 'installing');
  const h = q.data;

  const install = async () => {
    const s = getServer(id);
    if (!s || !h?.pm) return;
    setInstalling(true);
    try {
      await installSmartmontools(s, h.pm);
      q.refresh();
    } catch (e) {
      notify(tr('Не установлен', 'Not installed'), e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const problems =
    (h?.drives.filter((d) => d.problems.length).length ?? 0) +
    (h?.raids.filter((r) => r.degraded).length ?? 0) +
    (h?.pools.filter((p) => p.health !== 'ONLINE').length ?? 0);

  // smartctl doesn't see every disk (virtio ones, for example): show those too.
  const unread =
    h?.disks.filter(
      (d) => !h.drives.some((v) => v.dev.replace(/^\/dev\//, '').startsWith(d.name)),
    ) ?? [];
  const allVirtual = !!h?.disks.length && h.disks.every(isVirtualDisk);

  if (unsupported)
    return (
      <Screen>
        <ListSection footer={unsupportedText(platform)} />
      </Screen>
    );

  return (
    <Screen refreshing={q.loading && !!h} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !h && <ScreenSkeleton card={110} sections={[3]} />}
      {h && (
        <>
          <ListSection
            header={
              problems ? tr(`Проблем: ${problems}`, `Problems: ${problems}`) : tr('Диски', 'Disks')
            }
            footer={
              allVirtual
                ? tr(
                    'Диски виртуальные, за их исправностью следит хостинг. Вам важнее свободное место и бэкапы.',
                    'The disks are virtual, the hosting provider looks after them. Free space and backups matter more for you.',
                  )
                : tr(
                    'Агент проверяет диски раз в 30 минут. Чтобы он сообщил о сбое, включите алерт «Проблема с дисками».',
                    'The agent checks the disks every 30 minutes. To hear about a failure, turn on the “Disk problem” alert.',
                  )
            }>
            {[
              ...h.drives.map((d) => (
                <ListRow
                  key={d.dev}
                  icon={
                    d.ssd
                      ? { ios: 'memorychip', android: 'memory', web: 'memory' }
                      : { ios: 'internaldrive', android: 'storage', web: 'storage' }
                  }
                  iconColor={
                    d.problems.length
                      ? '#FF3B30'
                      : d.passed === null && d.temp == null
                        ? '#8E8E93'
                        : '#34C759'
                  }
                  title={`${d.dev.replace('/dev/', '')}${d.model ? ` · ${d.model}` : ''}`}
                  titleColor={d.problems.length ? theme.danger : undefined}
                  subtitle={driveSubtitle(d)}
                />
              )),
              ...unread.map((d) => (
                <ListRow
                  key={d.name}
                  icon={{ ios: 'internaldrive', android: 'storage', web: 'storage' }}
                  iconColor="#8E8E93"
                  title={`${d.name} · ${d.size}`}
                  subtitle={`${isVirtualDisk(d) ? tr('Виртуальный диск', 'Virtual disk') : d.model || (d.rota ? 'HDD' : 'SSD')}${h.smartctl && !isVirtualDisk(d) ? tr(' · SMART недоступен', ' · SMART unavailable') : ''}`}
                />
              )),
            ]}
          </ListSection>

          {!h.smartctl && !allVirtual && (
            <ListSection
              footer={tr(
                'smartctl (пакет smartmontools) читает самодиагностику дисков: износ SSD, сбойные сектора, температуру. Без него приложение не узнает, что диск скоро откажет.',
                'smartctl (the smartmontools package) reads drive self-diagnostics: SSD wear, bad sectors, temperature. Without it the app can’t tell that a drive is about to fail.',
              )}>
              {h.pm ? (
                <Button
                  title={tr('Установить smartmontools', 'Install smartmontools')}
                  variant="secondary"
                  loading={installing}
                  disabled={installing}
                  onPress={install}
                />
              ) : null}
            </ListSection>
          )}

          {h.raids.length > 0 && (
            <ListSection header="RAID (mdadm)">
              {h.raids.map((r) => (
                <ListRow
                  key={r.name}
                  icon={{ ios: 'square.stack.3d.up.fill', android: 'stacks', web: 'stacks' }}
                  iconColor={r.degraded ? '#FF3B30' : r.sync ? '#FF9500' : '#34C759'}
                  title={r.level ? `${r.name} · ${r.level}` : r.name}
                  titleColor={r.degraded ? theme.danger : undefined}
                  subtitle={`${r.degraded ? tr('работает не полностью: один из дисков выпал', 'degraded: a drive has dropped out') : r.state === 'active' ? tr('в порядке', 'OK') : r.state}${r.sync ? ` · ${r.sync}` : ''} · ${r.members}`}
                />
              ))}
            </ListSection>
          )}

          {h.pools.length > 0 && (
            <ListSection header="ZFS">
              {h.pools.map((p) => (
                <ListRow
                  key={p.name}
                  icon={{ ios: 'cylinder.split.1x2.fill', android: 'database', web: 'database' }}
                  iconColor={p.health === 'ONLINE' ? '#34C759' : '#FF3B30'}
                  title={p.name}
                  titleColor={p.health === 'ONLINE' ? undefined : theme.danger}
                  subtitle={`${p.health === 'ONLINE' ? tr('в порядке', 'OK') : p.health} · ${tr(`занято ${p.alloc} из ${p.size}`, `${p.alloc} of ${p.size} used`)}`}
                />
              ))}
            </ListSection>
          )}

          <ListSection>
            <ListRow
              icon={{ ios: 'bell.badge', android: 'notifications', web: 'notifications' }}
              iconColor="#FF3B30"
              title={tr('Настроить уведомления', 'Set up alerts')}
              chevron
              onPress={() => router.push(`/server/${id}/alerts`)}
            />
          </ListSection>
        </>
      )}
    </Screen>
  );
}
