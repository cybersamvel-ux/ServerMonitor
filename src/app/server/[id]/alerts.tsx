import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Badge, Card, Chip, ErrorText, Field, Input, Row, SectionTitle, notify } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { CRITICAL_PERCENT } from '@/lib/levels';
import { base64Encode, runAgent, useAgentQuery } from '@/lib/agent';
import {
  METRIC_LABELS,
  describeRule,
  needsTarget,
  newRuleId,
  type AlertEvent,
  type AlertMetric,
  type AlertRule,
} from '@/lib/alerts';
import {
  backgroundAvailable,
  checkAlertsNow,
  loadAlertSettings,
  setBackgroundChecks,
  triggerBackgroundForTesting,
} from '@/lib/background';
import {
  getPushToken,
  requestNotificationPermission,
  showLocalNotification,
} from '@/lib/notifications';
import { getServer, updateServer } from '@/lib/servers';

const METRICS = Object.keys(METRIC_LABELS) as AlertMetric[];

export default function AlertsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useAgentQuery<{ rules: AlertRule[] }>(id, ['alerts', 'get'], { root: true });
  const events = useAgentQuery<AlertEvent[]>(id, ['alerts', 'events']);
  const info = useAgentQuery<{ daemonRunning: boolean }>(id, ['info']);
  const { run, busy } = useAgentAction(id);

  // Local edits; null = show what the server has.
  const [draft, setDraft] = useState<AlertRule[] | null>(null);
  const rules = draft ?? q.data?.rules ?? [];
  const dirty = draft != null;

  const [metric, setMetric] = useState<AlertMetric>('cpu');
  const [op, setOp] = useState<'>' | '<'>('>');
  const [threshold, setThreshold] = useState(String(CRITICAL_PERCENT));
  const [minutes, setMinutes] = useState('2');
  const [target, setTarget] = useState('');

  const [bg, setBg] = useState<{ enabled: boolean; available: boolean } | null>(null);
  useEffect(() => {
    Promise.all([loadAlertSettings(), backgroundAvailable()]).then(([s, available]) =>
      setBg({ enabled: s.background, available }),
    );
  }, []);

  const addRule = () => {
    const t = Number(threshold);
    const rule: AlertRule = {
      id: newRuleId(),
      name: '',
      enabled: true,
      metric,
      op,
      threshold: needsTarget(metric) ? 0 : t,
      forSeconds: Math.round(Number(minutes || 0) * 60),
      ...(needsTarget(metric) ? { target: target.trim() } : {}),
    };
    rule.name = describeRule(rule);
    setDraft([...rules, rule]);
    setTarget('');
  };

  const save = () =>
    run(['alerts', 'set', base64Encode(JSON.stringify({ rules }))], {
      onDone: () => {
        setDraft(null);
        q.refresh();
      },
    });

  const enablePush = async () => {
    const token = await getPushToken();
    if (!token) {
      notify(
        'Push недоступен',
        'Нужен development build, связанный с EAS-проектом (npx eas-cli init). Пока можно включить фоновую проверку.',
      );
      return;
    }
    const server = getServer(id);
    if (!server) return;
    // Agent pushes carry the server hostname; remember it to open the right server on tap.
    const info = await runAgent<{ hostname: string }>(server, ['info']).catch(() => null);
    if (info?.hostname) updateServer(server.id, { agentHostname: info.hostname });
    if (await run(['push', 'add', token])) await run(['push', 'test']);
  };

  const testLocal = async () => {
    if (!(await requestNotificationPermission())) {
      notify('Нет разрешения', 'Разрешите уведомления для приложения в настройках телефона.');
      return;
    }
    await showLocalNotification('🔔 Проверка уведомлений', 'Если вы это видите, уведомления работают.', {
      serverId: id,
    });
  };

  const toggleBackground = async (enabled: boolean) => {
    if (enabled && !(await requestNotificationPermission())) {
      notify('Нет разрешения', 'Разрешите уведомления в настройках телефона.');
      return;
    }
    await setBackgroundChecks(enabled);
    setBg((s) => (s ? { ...s, enabled } : s));
  };

  const thresholdValid = needsTarget(metric) ? target.trim().length > 0 : threshold !== '' && !Number.isNaN(Number(threshold));

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={() => (q.refresh(), events.refresh())}>
      {info.data && !info.data.daemonRunning && (
        <Card>
          <ThemedText type="smallBold">Демон агента не запущен</ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            Правила никто не проверяет. Перезапустите сервис smagent в разделе «Сервисы» или
            переустановите агент.
          </ThemedText>
        </Card>
      )}
      <SectionTitle
        right={dirty ? <Button title="Сохранить на сервер" onPress={save} loading={busy?.startsWith('alerts set')} /> : null}>
        Правила
      </SectionTitle>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator />}
      {rules.length === 0 && q.data && (
        <ThemedText type="small" themeColor="textSecondary">
          Правил нет. Демон агента проверяет их каждые 15 секунд.
        </ThemedText>
      )}
      {rules.map((r) => (
        <Card key={r.id}>
          <Row style={styles.between}>
            <View style={styles.flex}>
              <ThemedText type="smallBold">{r.name || describeRule(r)}</ThemedText>
              <ThemedText type="small" themeColor="textSecondary">
                {describeRule(r)}
              </ThemedText>
            </View>
            <Switch
              value={r.enabled}
              onValueChange={(enabled) => setDraft(rules.map((x) => (x.id === r.id ? { ...x, enabled } : x)))}
            />
            <Chip label="✕" tone="danger" onPress={() => setDraft(rules.filter((x) => x.id !== r.id))} />
          </Row>
        </Card>
      ))}

      <Card>
        <ThemedText type="smallBold">Новое правило</ThemedText>
        <Row style={styles.wrap}>
          {METRICS.map((m) => (
            <Chip key={m} label={METRIC_LABELS[m]} active={metric === m} onPress={() => setMetric(m)} />
          ))}
        </Row>
        {needsTarget(metric) ? (
          <Field label={metric === 'container_down' ? 'Имя контейнера' : 'Имя сервиса'}>
            <Input value={target} onChangeText={setTarget} placeholder={metric === 'container_down' ? 'web' : 'nginx.service'} />
          </Field>
        ) : (
          <Row>
            <Chip label=">" active={op === '>'} onPress={() => setOp('>')} />
            <Chip label="<" active={op === '<'} onPress={() => setOp('<')} />
            <View style={styles.flex}>
              <Input value={threshold} onChangeText={setThreshold} keyboardType="decimal-pad" placeholder="90" />
            </View>
          </Row>
        )}
        <Field label="Сколько минут подряд" hint="0 — сразу">
          <Input value={minutes} onChangeText={setMinutes} keyboardType="number-pad" />
        </Field>
        <Button title="Добавить правило" variant="secondary" disabled={!thresholdValid} onPress={addRule} />
      </Card>

      <SectionTitle>Уведомления</SectionTitle>
      <Card>
        <Row style={styles.between}>
          <View style={styles.flex}>
            <ThemedText type="smallBold">Фоновая проверка</ThemedText>
            <ThemedText type="small" themeColor="textSecondary">
              Телефон сам заходит на серверы примерно раз в 15+ минут (решает ОС) и показывает новые
              алерты.
            </ThemedText>
          </View>
          {bg ? (
            <Switch value={bg.enabled} disabled={!bg.available} onValueChange={toggleBackground} />
          ) : (
            <ActivityIndicator />
          )}
        </Row>
        {bg && !bg.available && Platform.OS !== 'web' && (
          <ThemedText type="small" themeColor="textSecondary">
            Фоновые задачи отключены в системе (режим энергосбережения или запрет для приложения).
          </ThemedText>
        )}
        <Row style={styles.wrap}>
          <Chip
            label="Проверить сейчас"
            onPress={async () => notify('Готово', `Новых алертов: ${await checkAlertsNow()}`)}
          />
          <Chip label="Push от сервера" tone="accent" disabled={!!busy} onPress={enablePush} />
          <Chip label="Тест уведомления" onPress={testLocal} />
          {__DEV__ && Platform.OS !== 'web' && (
            <Chip
              label="Запустить фон (dev)"
              onPress={async () => {
                const ok = await triggerBackgroundForTesting();
                notify('Фоновая задача', ok ? 'Запущена — смотрите уведомления' : 'Не удалось запустить');
              }}
            />
          )}
        </Row>
        <ThemedText type="small" themeColor="textSecondary">
          Push приходит сразу, без участия телефона: агент сам шлёт его через Expo Push.
        </ThemedText>
      </Card>

      <SectionTitle>События</SectionTitle>
      <ErrorText error={events.error} />
      {events.data?.length === 0 && (
        <ThemedText type="small" themeColor="textSecondary">
          Пока ничего не срабатывало
        </ThemedText>
      )}
      {events.data
        ?.slice()
        .reverse()
        .slice(0, 50)
        .map((e) => (
          <Card key={e.id}>
            <Row style={styles.between}>
              <ThemedText type="smallBold" style={styles.flex}>
                {e.ruleName}
              </ThemedText>
              <Badge label={e.state === 'firing' ? 'сработал' : 'норма'} tone={e.state === 'firing' ? 'danger' : 'success'} />
            </Row>
            <ThemedText type="small" themeColor="textSecondary">
              {e.message} · {new Date(e.ts).toLocaleString()}
            </ThemedText>
          </Card>
        ))}
    </Screen>
  );
}

const styles = StyleSheet.create({
  between: { justifyContent: 'space-between' },
  flex: { flex: 1, gap: Spacing.half },
  wrap: { flexWrap: 'wrap' },
});
