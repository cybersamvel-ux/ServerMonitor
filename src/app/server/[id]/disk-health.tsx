import { router, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { HEALTH_COMMAND, installSmartmontools, parseHealth, type Drive } from '@/lib/disk-health';
import { tr } from '@/lib/i18n';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';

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
      'SMART недоступен — обычно так у виртуальных дисков VPS',
      'SMART unavailable — typical for virtual VPS disks',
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
  const q = useShellQuery(id, HEALTH_COMMAND, parse, { root: true });
  const [installing, setInstalling] = useState(false);
  const h = q.data;

  const install = async () => {
    const s = getServer(id);
    if (!s || !h?.pm) return;
    setInstalling(true);
    try {
      await installSmartmontools(s, h.pm);
      q.refresh();
    } catch (e) {
      Alert.alert(tr('Не установлен', 'Not installed'), e instanceof Error ? e.message : String(e));
    } finally {
      setInstalling(false);
    }
  };

  const problems =
    (h?.drives.filter((d) => d.problems.length).length ?? 0) +
    (h?.raids.filter((r) => r.degraded).length ?? 0) +
    (h?.pools.filter((p) => p.health !== 'ONLINE').length ?? 0);

  return (
    <Screen refreshing={q.loading && !!h} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !h && <ActivityIndicator style={styles.loader} />}
      {h && (
        <>
          <ListSection
            header={
              problems ? tr(`Проблем: ${problems}`, `Problems: ${problems}`) : tr('Диски', 'Disks')
            }
            footer={
              h.smartctl
                ? tr(
                    'Агент проверяет SMART, RAID и ZFS раз в 30 минут и пришлёт уведомление, если диск начнёт сбоить (алерт «Проблема с дисками»).',
                    'The agent checks SMART, RAID and ZFS every 30 minutes and notifies you if a disk starts failing (the “Disk problem” alert).',
                  )
                : undefined
            }>
            {h.drives.length
              ? h.drives.map((d) => (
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
                ))
              : h.disks.map((d) => (
                  <ListRow
                    key={d.name}
                    icon={{ ios: 'internaldrive', android: 'storage', web: 'storage' }}
                    iconColor="#8E8E93"
                    title={`${d.name} · ${d.size}`}
                    subtitle={`${d.model || (d.rota ? 'HDD' : tr('SSD / виртуальный', 'SSD / virtual'))}${h.smartctl ? tr(' · SMART недоступен', ' · SMART unavailable') : ''}`}
                  />
                ))}
          </ListSection>

          {!h.smartctl && (
            <ListSection
              footer={tr(
                'smartctl (пакет smartmontools) читает самодиагностику дисков: износ SSD, сбойные сектора, температуру. На VPS диски обычно виртуальные — SMART там недоступен, и ставить пакет незачем.',
                'smartctl (the smartmontools package) reads drive self-diagnostics: SSD wear, bad sectors, temperature. VPS disks are usually virtual — SMART isn’t available there, so there’s no need to install it.',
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
                  subtitle={`${r.degraded ? tr('деградировал — один из дисков выпал', 'degraded — a drive has dropped out') : r.state === 'active' ? tr('в порядке', 'OK') : r.state}${r.sync ? ` · ${r.sync}` : ''} · ${r.members}`}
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

const styles = StyleSheet.create({
  loader: { marginTop: 40 },
});
