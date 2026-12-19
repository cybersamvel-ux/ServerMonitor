import { useState } from 'react';
import {
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  StyleSheet,
  Switch,
  View,
} from 'react-native';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { Chip, ErrorText, Input } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import {
  checkRule,
  jailTitle,
  periodText,
  ruleSummary,
  toSeconds,
  type JailInfo,
  type JailRule,
} from '@/lib/fail2ban-rules';
import { tr } from '@/lib/i18n';

const MIN = 60;
const HOUR = 3600;
const DAY = 86400;

/** The rules of one jail. */
export function JailForm({
  jail,
  onSave,
  onReset,
  onTurnOff,
  onClose,
}: {
  jail: JailInfo;
  /** These throw; the form shows why and stays open. */
  onSave: (r: JailRule) => Promise<void>;
  onReset?: () => Promise<void>;
  onTurnOff?: () => Promise<void>;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [maxretry, setMaxretry] = useState(jail.maxretry);
  const [findtime, setFindtime] = useState(jail.findtime);
  const [bantime, setBantime] = useState(jail.bantime);
  const [increment, setIncrement] = useState(jail.increment);
  const [maxtime, setMaxtime] = useState(jail.maxtime);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  const rule: JailRule = { maxretry, findtime, bantime, increment, maxtime };
  let problem = '';
  try {
    checkRule(rule);
  } catch (e) {
    problem = e instanceof Error ? e.message : String(e);
  }

  const act = async (key: string, work: () => Promise<void>) => {
    setError(null);
    setBusy(key);
    try {
      await work();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal
      visible
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={ALL_ORIENTATIONS}
      onRequestClose={busy ? undefined : onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.flex, { backgroundColor: theme.background }]}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <ThemedText style={styles.title}>{jailTitle(jail.name)}</ThemedText>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {problem || ruleSummary(rule)}
          </ThemedText>

          <Choice
            label={
              jail.name === 'recidive'
                ? tr('Сколько банов подряд', 'How many bans')
                : tr('Сколько ошибок', 'How many failures')
            }
            value={maxretry}
            options={[3, 5, 10, 20]}
            text={String}
            parse={(s) => (/^\d+$/.test(s.trim()) ? Number(s) : null)}
            placeholder={tr('Например, 7', 'E.g. 7')}
            disabled={!!busy}
            onChange={setMaxretry}
          />
          {maxretry < 3 && (
            <ThemedText style={[styles.small, { color: theme.warning }]}>
              {tr(
                'Так легко заблокировать и себя. Добавьте свой адрес в исключения.',
                'This makes it easy to ban yourself. Add your address to the exceptions.',
              )}
            </ThemedText>
          )}
          <Choice
            label={tr('За какое время', 'Within')}
            value={findtime}
            options={[10 * MIN, HOUR, 6 * HOUR, DAY]}
            text={periodText}
            parse={toSeconds}
            placeholder={tr('Например, 30m или 2h', 'E.g. 30m or 2h')}
            disabled={!!busy}
            onChange={setFindtime}
          />
          <Choice
            label={tr('На сколько банить', 'Ban for')}
            value={bantime}
            options={[10 * MIN, HOUR, DAY, 7 * DAY, -1]}
            text={periodText}
            parse={toSeconds}
            placeholder={tr('Например, 12h или 3d', 'E.g. 12h or 3d')}
            disabled={!!busy}
            onChange={setBantime}
          />

          {bantime > 0 && (
            <>
              <View style={styles.switchRow}>
                <View style={styles.flex}>
                  <ThemedText style={styles.label}>
                    {tr('Каждый следующий бан дольше', 'Every next ban is longer')}
                  </ThemedText>
                  <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                    {tr('Для тех, кто возвращается', 'For those who come back')}
                  </ThemedText>
                </View>
                <Switch
                  style={styles.switch}
                  value={increment}
                  disabled={!!busy}
                  onValueChange={(on) => {
                    setIncrement(on);
                    if (on && !maxtime) setMaxtime(Math.max(7 * DAY, bantime));
                  }}
                />
              </View>
              {increment && (
                <Choice
                  label={tr('Но не дольше', 'But no longer than')}
                  value={maxtime ?? 0}
                  options={[DAY, 7 * DAY, 30 * DAY].filter((s) => s >= bantime)}
                  text={(s) => (s ? periodText(s) : tr('без предела', 'no limit'))}
                  parse={toSeconds}
                  placeholder={tr('Например, 14d', 'E.g. 14d')}
                  disabled={!!busy}
                  onChange={(s) => setMaxtime(s > 0 ? s : undefined)}
                />
              )}
            </>
          )}

          <ErrorText error={error} />
          <Button
            title={tr('Сохранить', 'Save')}
            loading={busy === 'save'}
            disabled={!!busy || !!problem}
            onPress={() => void act('save', () => onSave(rule))}
          />
          {onReset && (
            <Button
              title={tr('Вернуть прежние правила', 'Restore the previous rules')}
              variant="secondary"
              loading={busy === 'reset'}
              disabled={!!busy}
              onPress={() => void act('reset', onReset)}
            />
          )}
          {onTurnOff && (
            <Button
              title={tr('Выключить эту защиту', 'Turn this protection off')}
              variant="danger"
              loading={busy === 'off'}
              disabled={!!busy}
              onPress={() => void act('off', onTurnOff)}
            />
          )}
          <Button
            title={tr('Отмена', 'Cancel')}
            variant="secondary"
            disabled={!!busy}
            onPress={onClose}
          />
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'Адреса, которые уже забанены, остаются забаненными на прежний срок.',
              'Addresses already banned stay banned for their previous time.',
            )}
          </ThemedText>
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** Usual values as chips, the current unusual one among them, and any other by hand. */
function Choice({
  label,
  value,
  options,
  text,
  parse,
  placeholder,
  disabled,
  onChange,
}: {
  label: string;
  value: number;
  options: number[];
  text: (v: number) => string;
  parse: (s: string) => number | null;
  placeholder: string;
  disabled?: boolean;
  onChange: (v: number) => void;
}) {
  const [other, setOther] = useState<string | null>(null);
  const shown = other == null && !options.includes(value) ? [...options, value] : options;
  return (
    <View style={styles.field}>
      <ThemedText style={styles.label}>{label}</ThemedText>
      <View style={styles.chips}>
        {shown.map((v) => (
          <Chip
            key={v}
            label={text(v)}
            active={other == null && v === value}
            disabled={disabled}
            onPress={() => {
              setOther(null);
              onChange(v);
            }}
          />
        ))}
        <Chip
          label={tr('Другое', 'Other')}
          active={other != null}
          disabled={disabled}
          onPress={() => setOther('')}
        />
      </View>
      {other != null && (
        <Input
          value={other}
          autoFocus
          editable={!disabled}
          keyboardType="numbers-and-punctuation"
          placeholder={placeholder}
          onChangeText={(s) => {
            setOther(s);
            // 0 = not valid yet: the form says what is expected.
            onChange(s.trim() ? (parse(s) ?? 0) : 0);
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  content: {
    padding: Spacing.three,
    paddingTop: 20,
    gap: 14,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
  title: { fontSize: 22, lineHeight: 28, fontWeight: '700' },
  field: { gap: 8 },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  small: { fontSize: 13, lineHeight: 18 },
  switchRow: { flexDirection: 'row', alignItems: 'center', gap: 12 },
  switch: { alignSelf: 'center' },
});
