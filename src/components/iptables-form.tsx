import { useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { SegmentedControl } from '@/components/segmented-control';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { buildRule, type OwnRule } from '@/lib/iptables';

/** A new iptables rule of the app. */
export function IptablesForm({
  port: startPort = '',
  proto: startProto = 'tcp',
  onSave,
  onClose,
}: {
  port?: string;
  proto?: OwnRule['proto'];
  onSave: (r: OwnRule) => Promise<void>;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [action, setAction] = useState<OwnRule['action']>(startPort ? 'deny' : 'allow');
  const [proto, setProto] = useState<OwnRule['proto']>(startProto);
  const [port, setPort] = useState(startPort);
  const [from, setFrom] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);

  const submit = async () => {
    setError(null);
    setBusy(true);
    try {
      await onSave(buildRule({ action, proto, port, from }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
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
          <ThemedText style={styles.title}>{tr('Новое правило', 'New rule')}</ThemedText>
          <SegmentedControl
            value={action}
            onChange={setAction}
            options={[
              { value: 'allow', label: tr('Разрешить', 'Allow') },
              { value: 'deny', label: tr('Запретить', 'Deny') },
            ]}
          />
          <View style={styles.field}>
            <ThemedText style={styles.label}>{tr('Порт', 'Port')}</ThemedText>
            <Input
              value={port}
              onChangeText={setPort}
              placeholder={tr('Любой или, например, 8080', 'Any, or e.g. 8080')}
              keyboardType="numbers-and-punctuation"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
            />
          </View>
          <SegmentedControl
            value={proto}
            onChange={setProto}
            options={[
              { value: 'tcp', label: 'TCP' },
              { value: 'udp', label: 'UDP' },
              { value: 'all', label: tr('Оба', 'Both') },
            ]}
          />
          <View style={styles.field}>
            <ThemedText style={styles.label}>{tr('Для кого', 'For whom')}</ThemedText>
            <Input
              value={from}
              onChangeText={setFrom}
              placeholder={tr('Для всех или IP, подсеть', 'Everyone, or an IP or subnet')}
              keyboardType="numbers-and-punctuation"
              autoCapitalize="none"
              autoCorrect={false}
              editable={!busy}
            />
          </View>
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'Действует и на порты Docker. После сохранения приложение войдёт на сервер заново: если не получится, сервер сам вернёт прежние правила через минуту.',
              'Covers Docker ports too. After saving, the app logs in again: if it can’t, the server puts the previous rules back in a minute.',
            )}
          </ThemedText>
          <ErrorText error={error} />
          <Button
            title={tr('Добавить', 'Add')}
            loading={busy}
            disabled={!port.trim() && !from.trim()}
            onPress={() => void submit()}
          />
          <Button
            title={tr('Отмена', 'Cancel')}
            variant="secondary"
            disabled={busy}
            onPress={onClose}
          />
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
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
  field: { gap: 6 },
  label: { fontSize: 15, lineHeight: 20, fontWeight: '600' },
  small: { fontSize: 13, lineHeight: 18 },
});
