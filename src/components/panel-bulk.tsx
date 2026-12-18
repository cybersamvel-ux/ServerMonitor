import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ListRow, ListSection } from '@/components/grouped-list';
import { ThemedText } from '@/components/themed-text';
import { Field, Input } from '@/components/ui';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import type { Field as PanelField } from '@/lib/panel-adapters';

export type BulkRow = { line: string; ok: boolean; message: string };

/**
 * Splits pasted lines into values for the add form: the first word goes to the first
 * field, further words to the next fields; what a line lacks comes from `common`.
 */
export function bulkValues(fields: PanelField[], text: string, common: Record<string, string>) {
  return text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#'))
    .map((line) => {
      const words = line.split(/[\s;,|]+/).filter(Boolean);
      const values: Record<string, string> = {};
      fields.forEach((f, i) => {
        values[f.key] = words[i] ?? common[f.key] ?? f.initial ?? '';
      });
      const missing = fields.filter((f) => !f.optional && !values[f.key]).map((f) => f.label);
      return { line, values, missing };
    });
}

/** "Add from a list": one item per line, the remaining fields shared by all of them. */
export function PanelBulkAdd({
  fields,
  label,
  busy,
  progress,
  results,
  onSubmit,
  onCancel,
}: {
  fields: PanelField[];
  label: string;
  busy: boolean;
  progress: string | null;
  results: BulkRow[];
  onSubmit: (rows: { line: string; values: Record<string, string> }[]) => void;
  onCancel: () => void;
}) {
  const theme = useTheme();
  const [text, setText] = useState('');
  const [common, setCommon] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.slice(1).map((f) => [f.key, f.initial ?? ''])),
  );
  const rows = bulkValues(fields, text, common);
  const bad = rows.filter((r) => r.missing.length);
  const first = fields[0];
  return (
    <>
      <ListSection
        header={tr(`${label}: списком`, `${label}: from a list`)}
        footer={tr(
          `По одному в строке: ${first.label.toLowerCase()}. Остальные поля ниже — общие для всех строк.`,
          `One per line: ${first.label.toLowerCase()}. The fields below are shared by every line.`,
        )}>
        <View style={styles.form}>
          <Input
            multiline
            value={text}
            onChangeText={setText}
            placeholder={first.placeholder ? `${first.placeholder}\n…` : first.label}
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.multi}
            textAlignVertical="top"
          />
          {fields.slice(1).map((f) => (
            <Field key={f.key} label={f.optional ? f.label : `${f.label} *`}>
              <Input
                value={common[f.key]}
                onChangeText={(t) => setCommon((v) => ({ ...v, [f.key]: f.secret ? t : t.trim() }))}
                placeholder={f.placeholder}
                secureTextEntry={f.secret}
                textContentType={f.secret ? 'newPassword' : 'none'}
              />
            </Field>
          ))}
          {bad.length > 0 && (
            <ThemedText style={{ color: theme.warning, fontSize: 13 }}>
              {tr(
                `Не заполнено: ${[...new Set(bad.flatMap((r) => r.missing))].join(', ')}`,
                `Missing: ${[...new Set(bad.flatMap((r) => r.missing))].join(', ')}`,
              )}
            </ThemedText>
          )}
          <Button
            title={progress ?? tr(`Добавить: ${rows.length}`, `Add: ${rows.length}`)}
            loading={busy}
            disabled={busy || !rows.length || bad.length > 0}
            onPress={() => onSubmit(rows)}
          />
          <Button
            title={tr('Закрыть', 'Close')}
            variant="secondary"
            disabled={busy}
            onPress={onCancel}
          />
        </View>
      </ListSection>
      {results.length > 0 && <BulkResults rows={results} />}
    </>
  );
}

export function BulkResults({ rows, header }: { rows: BulkRow[]; header?: string }) {
  const theme = useTheme();
  const ok = rows.filter((r) => r.ok).length;
  return (
    <ListSection
      header={header ?? tr(`Готово: ${ok} из ${rows.length}`, `Done: ${ok} of ${rows.length}`)}>
      {rows.map((r, i) => (
        <ListRow
          key={`${i}:${r.line}`}
          icon={
            r.ok
              ? { ios: 'checkmark.circle.fill', android: 'check_circle', web: 'check_circle' }
              : { ios: 'xmark.octagon.fill', android: 'error', web: 'error' }
          }
          iconColor={r.ok ? theme.success : theme.danger}
          title={r.line}
          subtitle={r.message}
        />
      ))}
    </ListSection>
  );
}

const styles = StyleSheet.create({
  form: { padding: 12, gap: 10 },
  multi: { minHeight: 110, fontSize: 14 },
});
