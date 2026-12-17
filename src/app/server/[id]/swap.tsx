import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet } from 'react-native';

import { Button } from '@/components/button';
import { MetricBar } from '@/components/metric-bar';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Card, Chip, ErrorText, Field, Input, Row, SectionTitle } from '@/components/ui';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';
import { formatBytes, percent } from '@/lib/metrics';

type Swap = {
  total: number;
  used: number;
  swappiness: number;
  devices: { path: string; type: string; size: number; used: number }[];
};

const SIZES = [1024, 2048, 4096, 8192];

export default function SwapScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useAgentQuery<Swap>(id, ['swap', 'status']);
  const { run, busy } = useAgentAction(id);
  const [size, setSize] = useState(2048);
  const [swappiness, setSwappiness] = useState('');

  const s = q.data;
  const hasSwapfile = s?.devices.some((d) => d.path === '/swapfile');
  const swpValue = Number(swappiness);
  const swpValid = swappiness !== '' && Number.isInteger(swpValue) && swpValue >= 0 && swpValue <= 100;

  return (
    <Screen refreshing={q.loading && !!s} onRefresh={q.refresh}>
      <ErrorText error={q.error} />
      {q.loading && !s && <ActivityIndicator />}
      {s && (
        <>
          <Card>
            {s.total > 0 ? (
              <MetricBar
                label="Swap"
                value={percent(s.used, s.total)}
                detail={`${formatBytes(s.used)} / ${formatBytes(s.total)}`}
              />
            ) : (
              <ThemedText type="smallBold">Swap не настроен</ThemedText>
            )}
            {s.devices.map((d) => (
              <ThemedText key={d.path} type="code" themeColor="textSecondary">
                {d.path} ({d.type}) · {formatBytes(d.size)}
              </ThemedText>
            ))}
          </Card>

          {hasSwapfile ? (
            <Button
              title="Удалить /swapfile"
              variant="danger"
              loading={busy?.startsWith('swap remove')}
              disabled={!!busy}
              onPress={() =>
                run(['swap', 'remove'], {
                  confirm: ['Удалить swap-файл?', 'Если память занята, swapoff может занять время.'],
                  onDone: q.refresh,
                })
              }
            />
          ) : (
            <Card>
              <ThemedText type="smallBold">Создать /swapfile</ThemedText>
              <Row style={styles.wrap}>
                {SIZES.map((mb) => (
                  <Chip key={mb} label={`${mb / 1024} ГБ`} active={size === mb} onPress={() => setSize(mb)} />
                ))}
              </Row>
              <Button
                title={`Создать ${size / 1024} ГБ`}
                loading={busy?.startsWith('swap create')}
                disabled={!!busy}
                onPress={() =>
                  run(['swap', 'create', String(size)], {
                    confirm: ['Создать swap?', `Будет создан /swapfile на ${size / 1024} ГБ и добавлен в fstab.`],
                    onDone: q.refresh,
                  })
                }
              />
            </Card>
          )}

          <SectionTitle>Swappiness</SectionTitle>
          <Card>
            <ThemedText type="small" themeColor="textSecondary">
              Сейчас: {s.swappiness}. Меньше — ядро реже использует swap (для серверов часто ставят 10).
            </ThemedText>
            <Field label="Новое значение (0–100)">
              <Input value={swappiness} onChangeText={setSwappiness} keyboardType="number-pad" placeholder="10" />
            </Field>
            <Button
              title="Применить"
              variant="secondary"
              disabled={!swpValid || !!busy}
              onPress={() =>
                run(['swap', 'swappiness', String(swpValue)], {
                  onDone: () => {
                    setSwappiness('');
                    q.refresh();
                  },
                })
              }
            />
          </Card>
        </>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({ wrap: { flexWrap: 'wrap' } });
