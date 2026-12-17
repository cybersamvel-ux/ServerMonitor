import { useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ActivityIndicator, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Badge, Card, Chip, ErrorText, Field, Input, Row, SectionTitle } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { useAgentQuery } from '@/lib/agent';
import { usePrivacy } from '@/lib/privacy';

type Port = { proto: string; address: string; port: number; process: string; pid: number };
type FwRule = { num: number; to: string; action: string; from: string; v6: boolean };
type Firewall = {
  backend: 'ufw' | 'none';
  active: boolean;
  defaultIncoming: string;
  defaultOutgoing: string;
  rules: FwRule[];
};

export default function NetworkScreen() {
  const privacy = usePrivacy();
  const { id } = useLocalSearchParams<{ id: string }>();
  const ports = useAgentQuery<Port[]>(id, ['ports'], { root: true });
  const fw = useAgentQuery<Firewall>(id, ['firewall', 'status'], { root: true });
  const { run, busy } = useAgentAction(id);

  const [port, setPort] = useState('');
  const [proto, setProto] = useState<'tcp' | 'udp' | 'any'>('tcp');
  const [from, setFrom] = useState('');

  const refreshAll = () => {
    ports.refresh();
    fw.refresh();
  };

  const addRule = async (action: 'allow' | 'deny') => {
    const spec = proto === 'any' ? port.trim() : `${port.trim()}/${proto}`;
    const args = ['firewall', action, spec, ...(from.trim() ? ['--from', from.trim()] : [])];
    if (await run(args, { onDone: fw.refresh })) {
      setPort('');
      setFrom('');
    }
  };

  const portValid = /^\d{1,5}(:\d{1,5})?$/.test(port.trim());

  return (
    <Screen refreshing={(ports.loading && !!ports.data) || (fw.loading && !!fw.data)} onRefresh={refreshAll}>
      <SectionTitle>Файрвол</SectionTitle>
      <ErrorText error={fw.error} />
      {fw.loading && !fw.data && <ActivityIndicator />}
      {fw.data?.backend === 'none' && (
        <Card>
          <ThemedText type="small" themeColor="textSecondary">
            ufw не найден. Установите его: apt install ufw
          </ThemedText>
        </Card>
      )}
      {fw.data?.backend === 'ufw' && (
        <>
          <Card>
            <Row style={styles.between}>
              <View>
                <ThemedText type="smallBold">ufw {fw.data.active ? 'включён' : 'выключен'}</ThemedText>
                <ThemedText type="small" themeColor="textSecondary">
                  входящие: {fw.data.defaultIncoming} · исходящие: {fw.data.defaultOutgoing}
                </ThemedText>
              </View>
              <Switch
                value={fw.data.active}
                disabled={!!busy}
                onValueChange={(on) => {
                  run(['firewall', on ? 'enable' : 'disable'], {
                    confirm: on
                      ? ['Включить файрвол?', 'Порт SSH будет разрешён автоматически, остальные входящие — по правилам.']
                      : ['Выключить файрвол?', 'Все порты станут доступны извне.'],
                    onDone: fw.refresh,
                  });
                }}
              />
            </Row>
          </Card>

          {fw.data.rules.map((r) => (
            <Card key={`${r.num}-${r.to}-${r.v6}`}>
              <Row style={styles.between}>
                <View style={styles.flex}>
                  <ThemedText type="smallBold">
                    {privacy.host(r.to)} {r.v6 ? '(v6)' : ''}
                  </ThemedText>
                  <ThemedText type="small" themeColor="textSecondary">
                    от {privacy.host(r.from)}
                  </ThemedText>
                </View>
                <Badge label={r.action} tone={r.action.startsWith('ALLOW') ? 'success' : 'danger'} />
                <Chip
                  label="✕"
                  tone="danger"
                  disabled={!!busy}
                  onPress={() =>
                    run(['firewall', 'delete', String(r.num)], {
                      confirm: ['Удалить правило?', `${r.action} ${r.to} от ${r.from}`],
                      onDone: fw.refresh,
                    })
                  }
                />
              </Row>
            </Card>
          ))}

          <Card>
            <ThemedText type="smallBold">Новое правило</ThemedText>
            <Row>
              <View style={styles.flex}>
                <Field label="Порт">
                  <Input value={port} onChangeText={setPort} placeholder="8080 или 6000:6010" keyboardType="numbers-and-punctuation" />
                </Field>
              </View>
            </Row>
            <Row>
              {(['tcp', 'udp', 'any'] as const).map((p) => (
                <Chip key={p} label={p} active={proto === p} onPress={() => setProto(p)} />
              ))}
            </Row>
            <Field label="Откуда (необязательно)" hint="IP или подсеть, например 203.0.113.0/24">
              <Input value={from} onChangeText={setFrom} placeholder="Откуда угодно" keyboardType="numbers-and-punctuation" />
            </Field>
            <Row>
              <Button title="Разрешить" disabled={!portValid || !!busy} onPress={() => addRule('allow')} />
              <Button title="Запретить" variant="secondary" disabled={!portValid || !!busy} onPress={() => addRule('deny')} />
            </Row>
          </Card>
        </>
      )}

      <SectionTitle>Открытые порты</SectionTitle>
      <ErrorText error={ports.error} />
      {ports.loading && !ports.data && <ActivityIndicator />}
      {ports.data && (
        <Card>
          {ports.data.map((p) => (
            <Row key={`${p.proto}-${p.address}-${p.port}`} style={styles.portRow}>
              <ThemedText type="code" style={styles.portNum}>
                {p.port}/{p.proto}
              </ThemedText>
              <ThemedText type="small" themeColor="textSecondary" style={styles.flex} numberOfLines={1}>
                {privacy.host(p.address)} · {p.process || '—'}
              </ThemedText>
              {(p.address === '0.0.0.0' || p.address === '::' || p.address === '*') && (
                <Badge label="публичный" tone="warning" />
              )}
            </Row>
          ))}
        </Card>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  between: { justifyContent: 'space-between' },
  flex: { flex: 1 },
  portRow: { paddingVertical: Spacing.half },
  portNum: { width: 90 },
});
