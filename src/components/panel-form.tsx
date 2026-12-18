import { useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { Field, Input } from '@/components/ui';
import { tr } from '@/lib/i18n';
import type { Field as PanelField } from '@/lib/panel-adapters';

/** A small form for a panel action: fields from the adapter, one submit button. */
export function PanelForm({
  fields,
  submit,
  busy,
  onSubmit,
  onCancel,
}: {
  fields: PanelField[];
  submit: string;
  busy: boolean;
  onSubmit: (values: Record<string, string>) => void;
  onCancel?: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(fields.map((f) => [f.key, f.initial ?? ''])),
  );
  const missing = fields.some((f) => !f.optional && !values[f.key]?.trim());
  return (
    <View style={styles.form}>
      {fields.map((f) => (
        <Field key={f.key} label={f.label}>
          <Input
            value={values[f.key]}
            onChangeText={(t) => setValues((v) => ({ ...v, [f.key]: f.secret ? t : t.trim() }))}
            placeholder={f.placeholder}
            secureTextEntry={f.secret}
            textContentType={f.secret ? 'newPassword' : 'none'}
          />
        </Field>
      ))}
      <Button
        title={submit}
        loading={busy}
        disabled={missing || busy}
        onPress={() => onSubmit(values)}
      />
      {onCancel && (
        <Button
          title={tr('Отмена', 'Cancel')}
          variant="secondary"
          disabled={busy}
          onPress={onCancel}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  form: { padding: 12, gap: 10 },
});
