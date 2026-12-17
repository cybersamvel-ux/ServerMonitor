import { useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { ActivityIndicator, Platform, StyleSheet, Switch, View } from 'react-native';

import { Button } from '@/components/button';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import {
  Badge,
  Card,
  Chip,
  ErrorText,
  Field,
  Input,
  Row,
  SectionTitle,
  notify,
} from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { useAgentAction } from '@/hooks/use-agent-action';
import { CRITICAL_PERCENT } from '@/lib/levels';
import { base64Encode, runAgent, useAgentQuery } from '@/lib/agent';
import {
  ANY_CONTAINER,
  METRIC_GROUPS,
  METRIC_LABELS,
  describeRule,
  hasThreshold,
  isContainerMetric,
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

export default function AlertsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useAgentQuery<{ rules: AlertRule[]; default?: boolean }>(id, ['alerts', 'get'], {
    root: true,
  });
  const containers = useAgentQuery<{ name: string }[]>(id, ['docker', 'ps']);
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
  const [target, setTarget] = useState(ANY_CONTAINER);

  const pickMetric = (m: AlertMetric) => {
    setMetric(m);
    setTarget(isContainerMetric(m) ? ANY_CONTAINER : '');
    if (hasThreshold(m)) setThreshold(m === 'load1' ? '4' : String(CRITICAL_PERCENT));
  };

  const addDefaults = async () => {
    const server = getServer(id);
    if (!server) return;
    try {
      const d = await runAgent<{ rules: AlertRule[] }>(server, ['alerts', 'defaults']);
      const have = new Set(rules.map((r) => r.id));
      const missing = d.rules.filter((r) => !have.has(r.id));
      if (missing.length === 0) notify('Уже есть', 'Все правила по умолчанию уже в списке.');
      else setDraft([...rules, ...missing]);
    } catch {
      notify('Обновите агент', 'Правила по умолчанию есть в агенте версии 0.2.0 и новее.');
    }
  };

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
      threshold: hasThreshold(metric) ? t : 0,
      forSeconds: Math.round(Number(minutes || 0) * 60),
      ...(needsTarget(metric) ? { target: target.trim() } : {}),
    };
    rule.name = describeRule(rule);
    setDraft([...rules, rule]);
    if (!isContainerMetric(metric)) setTarget('');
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
    await showLocalNotification(
      '🔔 Проверка уведомлений',
      'Если вы это видите, уведомления работают.',
      {
        serverId: id,
      },
    );
  };

  const toggleBackground = async (enabled: boolean) => {
    if (enabled && !(await requestNotificationPermission())) {
      notify('Нет разрешения', 'Разрешите уведомления в настройках телефона.');
      return;
    }
    await setBackgroundChecks(enabled);
    setBg((s) => (s ? { ...s, enabled } : s));
  };

  const thresholdValid =
    (!needsTarget(metric) || target.trim().length > 0) &&
    (!hasThreshold(metric) || (threshold !== '' && !Number.isNaN(Number(threshold))));
  const containerNames = [...new Set((containers.data ?? []).map((c) => c.name))].sort();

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
        right={
          dirty ? (
            <Button
              title="Сохранить на сервер"
              onPress={save}
              loading={busy?.startsWith('alerts set')}
            />
          ) : null
        }>
        Правила
      </SectionTitle>
      <ErrorText error={q.error} />
      {q.loading && !q.data && <ActivityIndicator />}
      {q.data?.default && !dirty && (
        <Card>
          <ThemedText type="smallBold">Действуют правила по умолчанию</ThemedText>
          <ThemedText type="small" themeColor="textSecondary">
            Агент следит за CPU, памятью, диском и контейнерами Docker, пока вы не сохраните свой
            список. Можно выключить или удалить лишнее и добавить свои правила.
          </ThemedText>
        </Card>
      )}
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
              onValueChange={(enabled) =>
                setDraft(rules.map((x) => (x.id === r.id ? { ...x, enabled } : x)))
              }
            />
            <Chip
              label="✕"
              tone="danger"
              onPress={() => setDraft(rules.filter((x) => x.id !== r.id))}
            />
          </Row>
        </Card>
      ))}

      {q.data && !q.data.default && (
        <Button title="Добавить правила по умолчанию" variant="secondary" onPress={addDefaults} />
      )}

      <Card>
        <ThemedText type="smallBold">Новое правило</ThemedText>
        {METRIC_GROUPS.map((g) => (
          <View key={g.title} style={styles.group}>
            <ThemedText type="small" themeColor="textSecondary">
              {g.title}
            </ThemedText>
            <Row style={styles.wrap}>
              {g.metrics.map((m) => (
                <Chip
                  key={m}
                  label={METRIC_LABELS[m]}
                  active={metric === m}
                  onPress={() => pickMetric(m)}
                />
              ))}
            </Row>
          </View>
        ))}
        {isContainerMetric(metric) && (
          <Field
            label="Какой контейнер"
            hint={
              target === ANY_CONTAINER
                ? 'Каждый контейнер проверяется отдельно, в том числе новые'
                : undefined
            }>
            <Row style={styles.wrap}>
              <Chip
                label="Любой"
                active={target === ANY_CONTAINER}
                onPress={() => setTarget(ANY_CONTAINER)}
              />
              {containerNames.map((n) => (
                <Chip key={n} label={n} active={target === n} onPress={() => setTarget(n)} />
              ))}
            </Row>
            {containerNames.length === 0 && (
              <Input
                value={target === ANY_CONTAINER ? '' : target}
                onChangeText={(v) => setTarget(v || ANY_CONTAINER)}
                placeholder="имя контейнера"
              />
            )}
          </Field>
        )}
        {metric === 'service_down' && (
          <Field label="Имя сервиса">
            <Input value={target} onChangeText={setTarget} placeholder="nginx.service" />
          </Field>
        )}
        {hasThreshold(metric) && (
          <Row>
            <Chip label=">" active={op === '>'} onPress={() => setOp('>')} />
            <Chip label="<" active={op === '<'} onPress={() => setOp('<')} />
            <View style={styles.flex}>
              <Input
                value={threshold}
                onChangeText={setThreshold}
                keyboardType="decimal-pad"
                placeholder="90"
              />
            </View>
            <ThemedText themeColor="textSecondary">{metric === 'load1' ? '' : '%'}</ThemedText>
          </Row>
        )}
        <Field label="Сколько минут подряд" hint="0 — сразу">
          <Input value={minutes} onChangeText={setMinutes} keyboardType="number-pad" />
        </Field>
        <Button
          title="Добавить правило"
          variant="secondary"
          disabled={!thresholdValid}
          onPress={addRule}
        />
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
                notify(
                  'Фоновая задача',
                  ok ? 'Запущена — смотрите уведомления' : 'Не удалось запустить',
                );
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
              <Badge
                label={e.state === 'firing' ? 'сработал' : 'норма'}
                tone={e.state === 'firing' ? 'danger' : 'success'}
              />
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
  group: { gap: Spacing.one },
});
