import * as Haptics from 'expo-haptics';
import { router, useLocalSearchParams } from 'expo-router';
import { SymbolView } from 'expo-symbols';
import { useState } from 'react';
import {
  ActionSheetIOS,
  ActivityIndicator,
  Alert,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Switch,
  TextInput,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { Screen } from '@/components/screen';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import {
  agentAtLeast,
  base64Encode,
  runAgent,
  useAgentQuery,
  type AgentVersion,
} from '@/lib/agent';
import { setSiteRule, siteRule, type AlertRule } from '@/lib/alerts';
import { plural } from '@/lib/format';
import { useNow } from '@/lib/maintenance';
import { getServer } from '@/lib/servers';
import {
  SITES_MIN_AGENT,
  checkSiteNow,
  durationText,
  newSiteId,
  normalizeUrl,
  saveSites,
  typicalMs,
  uptime,
  uptimeText,
  type Site,
  type SiteResult,
  type SiteView,
} from '@/lib/sites';

const DELAYS = [
  { value: 0, label: 'Сразу' },
  { value: 120, label: '2 мин' },
  { value: 300, label: '5 мин' },
  { value: 900, label: '15 мин' },
];

export default function SitesScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const theme = useTheme();
  const now = useNow(30_000);
  const version = useAgentQuery<AgentVersion>(id, ['version']);
  const ok = agentAtLeast(version.data?.version, SITES_MIN_AGENT);
  const q = useAgentQuery<{ sites: SiteView[] }>(ok ? id : undefined, ['sites', 'list'], {
    pollMs: 30_000,
  });
  const rulesQ = useAgentQuery<{ rules: AlertRule[] }>(ok ? id : undefined, ['alerts', 'get']);

  const [adding, setAdding] = useState(false);
  const [url, setUrl] = useState('');
  const [keyword, setKeyword] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [checks, setChecks] = useState<Record<string, SiteResult>>({});

  const sites = q.data?.sites ?? [];
  const rule = rulesQ.data ? siteRule(rulesQ.data.rules) : undefined;
  const alertOn = !!rule?.enabled;
  const down = sites.filter((s) => s.result && !s.result.ok);

  const haptic = (type: Haptics.NotificationFeedbackType) => {
    if (Platform.OS !== 'web') Haptics.notificationAsync(type).catch(() => {});
  };
  const fail = (e: unknown) => {
    haptic(Haptics.NotificationFeedbackType.Error);
    Alert.alert('Не получилось', e instanceof Error ? e.message : String(e));
  };

  const plain = (list: SiteView[]): Site[] =>
    list.map(({ id: sid, url: u, keyword: k }) => ({
      id: sid,
      url: u,
      ...(k ? { keyword: k } : {}),
    }));

  const resetForm = () => {
    setAdding(false);
    setEditing(null);
    setUrl('');
    setKeyword('');
  };

  const submit = async () => {
    const server = getServer(id);
    const u = normalizeUrl(url);
    if (!server) return;
    if (!u) {
      Alert.alert(
        'Неверный адрес',
        'Введите адрес сайта, например example.com или https://example.com/health',
      );
      return;
    }
    const k = keyword.trim();
    if (!editing && sites.some((s) => s.url === u && (s.keyword ?? '') === k)) {
      Alert.alert('Уже есть', 'Этот сайт уже проверяется.');
      return;
    }
    setSaving(true);
    try {
      // Try it first from the server, so a typo shows up right away.
      const r = await checkSiteNow(server, { url: u, keyword: k || undefined });
      if (!r.ok) {
        const go = await new Promise<boolean>((resolve) =>
          Alert.alert(
            'Сайт сейчас не отвечает',
            `С сервера: ${r.error ?? 'ошибка'}.\n\nВсё равно добавить? Тогда агент будет присылать уведомление, пока сайт не заработает.`,
            [
              { text: 'Отмена', style: 'cancel', onPress: () => resolve(false) },
              { text: 'Добавить', onPress: () => resolve(true) },
            ],
          ),
        );
        if (!go) return;
      }
      const next: Site[] = editing
        ? plain(sites).map((s) =>
            s.id === editing ? { id: s.id, url: u, ...(k ? { keyword: k } : {}) } : s,
          )
        : [...plain(sites), { id: newSiteId(), url: u, ...(k ? { keyword: k } : {}) }];
      await saveSites(server, next);
      // First site: switch the alert on, unless the user turned it off before.
      if (!editing && sites.length === 0 && rulesQ.data && !rule) {
        await runAgent(
          server,
          [
            'alerts',
            'set',
            base64Encode(JSON.stringify({ rules: setSiteRule(rulesQ.data.rules, {}) })),
          ],
          { root: true },
        ).catch(() => {});
        rulesQ.refresh();
      }
      haptic(Haptics.NotificationFeedbackType.Success);
      resetForm();
      q.refresh();
    } catch (e) {
      fail(e);
    } finally {
      setSaving(false);
    }
  };

  const remove = (s: SiteView) => {
    Alert.alert(`Удалить ${s.name}?`, 'Агент перестанет его проверять, история пропадёт.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Удалить',
        style: 'destructive',
        onPress: async () => {
          const server = getServer(id);
          if (!server) return;
          setBusy(s.id);
          try {
            await saveSites(
              server,
              plain(sites).filter((x) => x.id !== s.id),
            );
            haptic(Haptics.NotificationFeedbackType.Success);
            q.refresh();
          } catch (e) {
            fail(e);
          } finally {
            setBusy(null);
          }
        },
      },
    ]);
  };

  const checkNow = async (s: SiteView) => {
    const server = getServer(id);
    if (!server) return;
    setBusy(s.id);
    try {
      const r = await checkSiteNow(server, s);
      setChecks((c) => ({ ...c, [s.id]: r }));
      haptic(
        r.ok ? Haptics.NotificationFeedbackType.Success : Haptics.NotificationFeedbackType.Warning,
      );
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  const edit = (s: SiteView) => {
    setEditing(s.id);
    setUrl(s.url);
    setKeyword(s.keyword ?? '');
    setAdding(true);
  };

  const actions = (s: SiteView) => {
    const items = [
      { label: 'Проверить сейчас', run: () => checkNow(s) },
      {
        label: 'Проверить с телефона и из разных стран',
        run: () =>
          router.push({
            pathname: '/site-check',
            params: { url: s.url, keyword: s.keyword ?? '' },
          }),
      },
      { label: 'Открыть в браузере', run: () => Linking.openURL(s.url).catch(() => {}) },
      { label: 'Изменить', run: () => edit(s) },
      { label: 'Удалить', run: () => remove(s), destructive: true },
    ];
    if (Platform.OS === 'ios') {
      ActionSheetIOS.showActionSheetWithOptions(
        {
          title: s.name,
          message: s.keyword ? `${s.url}\nищем на странице: «${s.keyword}»` : s.url,
          options: [...items.map((x) => x.label), 'Отмена'],
          cancelButtonIndex: items.length,
          destructiveButtonIndex: items.length - 1,
        },
        (i) => items[i]?.run(),
      );
    } else {
      Alert.alert(s.name, s.url, [
        ...items.map((x) => ({ text: x.label, onPress: x.run })),
        { text: 'Отмена', style: 'cancel' as const },
      ]);
    }
  };

  const setAlert = async (patch: Partial<Pick<AlertRule, 'enabled' | 'forSeconds'>>) => {
    const server = getServer(id);
    if (!server || !rulesQ.data) return;
    setBusy('alert');
    try {
      await runAgent(
        server,
        [
          'alerts',
          'set',
          base64Encode(JSON.stringify({ rules: setSiteRule(rulesQ.data.rules, patch) })),
        ],
        { root: true },
      );
      rulesQ.refresh();
    } catch (e) {
      fail(e);
    } finally {
      setBusy(null);
    }
  };

  if (version.data && !ok) {
    return (
      <Screen>
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <ThemedText style={styles.title}>Нужен агент {SITES_MIN_AGENT}</ThemedText>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            Сайты проверяет агент на сервере — раз в минуту, даже когда приложение закрыто, и
            присылает уведомление, если сайт перестал открываться. Обновите агент на экране сервера.
          </ThemedText>
        </View>
      </Screen>
    );
  }

  return (
    <Screen refreshing={false} onRefresh={() => (q.refresh(), rulesQ.refresh())}>
      {/* Summary */}
      {sites.length > 0 && (
        <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
          <View style={styles.row}>
            <SymbolView
              name={
                down.length
                  ? { ios: 'exclamationmark.triangle.fill', android: 'warning', web: 'warning' }
                  : { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
              }
              size={28}
              tintColor={down.length ? theme.danger : theme.success}
            />
            <View style={styles.flex}>
              <ThemedText style={styles.title}>
                {down.length
                  ? `${down.length} ${plural(down.length, 'сайт не отвечает', 'сайта не отвечают', 'сайтов не отвечают')}`
                  : sites.length === 1
                    ? 'Сайт работает'
                    : 'Все сайты работают'}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                Проверка с сервера раз в минуту
              </ThemedText>
            </View>
          </View>
          <View style={[styles.alertRow, { borderTopColor: theme.border }]}>
            <View style={styles.flex}>
              <ThemedText style={styles.label}>Уведомлять о сбоях</ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {alertOn ? 'и когда сайт снова заработает' : 'не уведомляем'}
              </ThemedText>
            </View>
            {busy === 'alert' || rulesQ.loading ? (
              <ActivityIndicator />
            ) : (
              <Switch value={alertOn} onValueChange={(v) => setAlert({ enabled: v })} />
            )}
          </View>
          {alertOn && rule && (
            <View style={styles.delay}>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                Если не отвечает дольше
              </ThemedText>
              <SegmentedControl<number>
                value={DELAYS.some((d) => d.value === rule.forSeconds) ? rule.forSeconds : 120}
                options={DELAYS}
                onChange={(v) => setAlert({ forSeconds: v })}
              />
            </View>
          )}
        </View>
      )}

      {(!q.data && q.loading) || (!version.data && version.loading) ? (
        <ActivityIndicator style={styles.loader} />
      ) : null}
      <ErrorText error={q.error ?? version.error} />

      {q.data && sites.length === 0 && !adding && (
        <View style={[styles.card, styles.empty, { backgroundColor: theme.backgroundElement }]}>
          <SymbolView
            name={{ ios: 'globe', android: 'public', web: 'public' }}
            size={36}
            tintColor={theme.accent}
          />
          <ThemedText style={[styles.title, styles.center]}>Следите за сайтами</ThemedText>
          <ThemedText style={[styles.small, styles.center, { color: theme.textSecondary }]}>
            Агент будет раз в минуту открывать сайт с сервера и пришлёт уведомление, если он
            перестанет открываться, отдаст ошибку или на странице пропадёт нужный текст.
          </ThemedText>
        </View>
      )}

      {/* Sites */}
      {sites.length > 0 && (
        <View style={[styles.list, { backgroundColor: theme.backgroundElement }]}>
          {sites.map((s, n) => (
            <SiteRow
              key={s.id}
              site={s}
              check={checks[s.id]}
              now={now}
              busy={busy === s.id}
              first={n === 0}
              onPress={() => actions(s)}
            />
          ))}
        </View>
      )}

      {/* Add / edit */}
      {q.data &&
        (adding ? (
          <View style={[styles.card, { backgroundColor: theme.backgroundElement }]}>
            <ThemedText style={styles.label}>{editing ? 'Изменить сайт' : 'Новый сайт'}</ThemedText>
            <TextInput
              value={url}
              onChangeText={setUrl}
              placeholder="example.com или https://…/health"
              placeholderTextColor={theme.textSecondary}
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              autoFocus
              style={[styles.input, { color: theme.text, backgroundColor: theme.background }]}
            />
            <TextInput
              value={keyword}
              onChangeText={setKeyword}
              placeholder="Текст на странице (необязательно)"
              placeholderTextColor={theme.textSecondary}
              autoCorrect={false}
              style={[styles.input, { color: theme.text, backgroundColor: theme.background }]}
            />
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              Сайт считается рабочим, если отвечает за 10 секунд с кодом меньше 400 и, если задан
              текст, он есть на странице. Перенаправления учитываются.
            </ThemedText>
            <View style={styles.buttons}>
              <View style={styles.flex}>
                <Button title="Отмена" variant="secondary" onPress={resetForm} disabled={saving} />
              </View>
              <View style={styles.flex}>
                <Button
                  title={editing ? 'Сохранить' : 'Добавить'}
                  onPress={submit}
                  loading={saving}
                  disabled={!url.trim()}
                />
              </View>
            </View>
          </View>
        ) : (
          <Button
            title="Добавить сайт"
            variant={sites.length ? 'secondary' : 'primary'}
            onPress={() => setAdding(true)}
          />
        ))}
    </Screen>
  );
}

function SiteRow({
  site,
  check,
  now,
  busy,
  first,
  onPress,
}: {
  site: SiteView;
  check?: SiteResult;
  now: number;
  busy: boolean;
  first: boolean;
  onPress: () => void;
}) {
  const theme = useTheme();
  const r = site.result;
  const shown = check && (!r || check.checkedAt > r.checkedAt) ? check : r;
  const up = uptime(r);
  const typical = typicalMs(r);
  const color = !shown ? theme.textSecondary : shown.ok ? theme.success : theme.danger;

  let line: string;
  if (!shown) line = 'ждём первую проверку…';
  else if (!shown.ok)
    line = `${shown.error ?? 'не отвечает'}${r && !r.ok ? ` · уже ${durationText(now - r.since)}` : ''}`;
  else line = [shown.status ? `${shown.status}` : '', `${shown.ms} мс`].filter(Boolean).join(' · ');
  const stale = r && now - r.checkedAt > 5 * 60_000;

  return (
    <Pressable
      onPress={onPress}
      disabled={busy}
      style={({ pressed }) => [
        styles.siteRow,
        !first && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border },
        pressed && { backgroundColor: theme.backgroundSelected },
      ]}>
      <View style={styles.row}>
        <View style={[styles.dot, { backgroundColor: color }]} />
        <View style={styles.flex}>
          <ThemedText style={styles.label} numberOfLines={1}>
            {site.name}
          </ThemedText>
          <ThemedText
            style={[
              styles.small,
              { color: shown && !shown.ok ? theme.danger : theme.textSecondary },
            ]}
            numberOfLines={2}>
            {line}
            {site.keyword ? ` · «${site.keyword}»` : ''}
          </ThemedText>
          {stale && (
            <ThemedText style={[styles.small, { color: theme.warning }]}>
              {`Последняя проверка ${durationText(now - r.checkedAt)} назад — демон агента запущен?`}
            </ThemedText>
          )}
        </View>
        {busy ? (
          <ActivityIndicator />
        ) : (
          up != null && (
            <View style={styles.right}>
              <ThemedText style={[styles.label, styles.num]}>{uptimeText(up)}</ThemedText>
              <ThemedText style={[styles.tiny, { color: theme.textSecondary }]}>
                {typical != null ? `≈${typical} мс` : 'за сутки'}
              </ThemedText>
            </View>
          )
        )}
      </View>
      {r?.history && r.history.length > 1 && <Bars history={r.history} />}
    </Pressable>
  );
}

/** Last 24 h as hourly bars: green = all checks fine, orange = some failed, red = mostly down. */
function Bars({ history }: { history: number[] }) {
  const theme = useTheme();
  const hours = 24;
  const buckets: (number | null)[] = [];
  for (let i = hours - 1; i >= 0; i--) {
    const end = history.length - i * 60;
    const part = history.slice(Math.max(0, end - 60), Math.max(0, end));
    buckets.push(part.length ? part.filter((v) => v < 0).length / part.length : null);
  }
  return (
    <View style={styles.bars}>
      {buckets.map((f, i) => (
        <View
          key={i}
          style={[
            styles.bar,
            {
              backgroundColor:
                f == null
                  ? theme.backgroundSelected
                  : f === 0
                    ? theme.success
                    : f < 0.5
                      ? theme.warning
                      : theme.danger,
              opacity: f == null ? 1 : 0.85,
            },
          ]}
        />
      ))}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  center: { textAlign: 'center' },
  loader: { marginTop: 24 },
  card: { borderRadius: 16, padding: 16, gap: 10 },
  empty: { alignItems: 'center', paddingVertical: 24 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  title: { fontSize: 17, lineHeight: 22, fontWeight: '600' },
  label: { fontSize: 16, lineHeight: 21, fontWeight: '500' },
  small: { fontSize: 13, lineHeight: 18 },
  tiny: { fontSize: 11, lineHeight: 14 },
  num: { fontVariant: ['tabular-nums'] },
  alertRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
  },
  delay: { gap: 8 },
  list: { borderRadius: 16, overflow: 'hidden' },
  siteRow: { paddingHorizontal: 16, paddingVertical: 12, gap: 10 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  right: { alignItems: 'flex-end' },
  bars: { flexDirection: 'row', gap: 2, height: 14, marginLeft: 22 },
  bar: { flex: 1, borderRadius: 2 },
  input: { borderRadius: 10, paddingHorizontal: 12, height: 44, fontSize: 16 },
  buttons: { flexDirection: 'row', gap: 10 },
});
