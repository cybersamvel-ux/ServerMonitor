import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { Button } from '@/components/button';
import { ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { confirmAction, ErrorText, Input, notify } from '@/components/ui';
import { ScreenSkeleton } from '@/components/skeleton';
import { Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { applyManifest, diffManifest, getManifestCommand, kubeSelection } from '@/lib/k8s';
import { getServer } from '@/lib/servers';
import { useShellQuery } from '@/lib/shell-query';
import { useBusyState } from '@/lib/refresh-tracker';

const SAMPLE = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: hello
spec:
  replicas: 1
  selector:
    matchLabels: { app: hello }
  template:
    metadata:
      labels: { app: hello }
    spec:
      containers:
        - name: web
          image: nginx:alpine
          ports: [{ containerPort: 80 }]
`;

/** Paste YAML, see `kubectl diff`, then apply. With kind/ns/name: edit that resource. */
export default function KubeApplyScreen() {
  const { id, kind, ns, name } = useLocalSearchParams<{
    id: string;
    kind?: string;
    ns?: string;
    name?: string;
  }>();
  const theme = useTheme();
  const { context, ns: selNs } = kubeSelection(id);
  const current = useShellQuery(
    id,
    kind && ns && name ? getManifestCommand(context, kind, ns, name) : null,
    (r) => r.stdout,
    { root: true },
  );
  const [edited, setYaml] = useState<string | null>(null);
  const [namespace, setNamespace] = useState(ns ?? selNs ?? '');
  const [diff, setDiff] = useState<string | null>(null);
  const [busy, setBusy] = useBusyState<'diff' | 'apply' | null>(null, 'busy');
  const [error, setError] = useState<unknown>(null);

  // The resource's manifest fills the editor until the user changes it.
  const fetched = current.data ?? '';
  const fetchedOk = /^(apiVersion|kind):/m.test(fetched);
  const yaml = edited ?? (fetchedOk ? fetched.trimEnd() + '\n' : '');
  const loadError =
    fetched && !fetchedOk ? new Error(fetched.trim().split('\n').slice(-3).join('\n')) : null;

  const nsArg = namespace.trim() || undefined;

  const showDiff = async () => {
    const s = getServer(id);
    if (!s) return;
    setBusy('diff');
    setError(null);
    try {
      setDiff(await diffManifest(s, context, yaml, nsArg));
    } catch (e) {
      setDiff(null);
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  const apply = async () => {
    const s = getServer(id);
    if (!s) return;
    if (
      !(await confirmAction(
        tr('Применить манифест?', 'Apply the manifest?'),
        diff === ''
          ? tr('kubectl diff не нашёл изменений.', 'kubectl diff found no changes.')
          : tr(
              'Ресурсы будут созданы или изменены (kubectl apply). Посмотреть изменения можно кнопкой «Что изменится».',
              'Resources are created or changed (kubectl apply). "What changes" shows the difference.',
            ),
        tr('Применить', 'Apply'),
        false,
      ))
    )
      return;
    setBusy('apply');
    setError(null);
    try {
      const out = await applyManifest(s, context, yaml, nsArg);
      notify(
        tr('Применено', 'Applied'),
        String(out ?? '')
          .split('\n')
          .slice(0, 8)
          .join('\n'),
      );
      if (kind) router.back();
      else setDiff(null);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  };

  return (
    <Screen>
      <Stack.Screen options={{ title: name ? name : tr('Манифест', 'Manifest') }} />
      {current.loading && kind && !current.data && <ScreenSkeleton sections={[3]} icon={false} />}
      <ErrorText error={current.error ?? loadError} />
      <ListSection
        header="YAML"
        footer={tr(
          'Можно несколько документов через ---. Пространство имён — для ресурсов, где оно не указано.',
          'Several documents separated by --- are fine. The namespace applies where none is set.',
        )}>
        <View style={styles.form}>
          <Input
            value={namespace}
            onChangeText={setNamespace}
            placeholder={tr('Пространство имён (default)', 'Namespace (default)')}
          />
          <Input
            value={yaml}
            onChangeText={(t) => {
              setYaml(t);
              setDiff(null);
            }}
            placeholder={SAMPLE}
            multiline
            style={[styles.yaml, { color: theme.text }]}
          />
          {!yaml && !kind && (
            <Button
              title={tr('Вставить пример', 'Insert an example')}
              variant="secondary"
              onPress={() => setYaml(SAMPLE)}
            />
          )}
        </View>
      </ListSection>

      <View style={styles.buttons}>
        <Button
          title={tr('Что изменится', 'What changes')}
          variant="secondary"
          loading={busy === 'diff'}
          disabled={!yaml.trim() || !!busy}
          onPress={showDiff}
        />
        <Button
          title={tr('Применить', 'Apply')}
          loading={busy === 'apply'}
          disabled={!yaml.trim() || !!busy}
          onPress={apply}
        />
      </View>
      <ErrorText error={error} />

      {diff !== null && (
        <View style={[styles.diffBox, { backgroundColor: theme.backgroundElement }]}>
          {diff === '' ? (
            <ThemedText themeColor="textSecondary">{tr('Изменений нет', 'No changes')}</ThemedText>
          ) : (
            <ScrollView horizontal>
              <Text selectable style={styles.diff}>
                {diff
                  .split('\n')
                  .filter((l) => !l.startsWith('diff -u') && !/^(\+\+\+|---) /.test(l))
                  .slice(0, 400)
                  .map((l, i) => (
                    <Text
                      key={i}
                      style={{
                        color: l.startsWith('+')
                          ? '#34C759'
                          : l.startsWith('-')
                            ? '#FF3B30'
                            : theme.textSecondary,
                      }}>
                      {l + '\n'}
                    </Text>
                  ))}
              </Text>
            </ScrollView>
          )}
        </View>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  form: { padding: Spacing.three, gap: Spacing.two },
  yaml: {
    minHeight: 260,
    textAlignVertical: 'top',
    fontFamily: 'Menlo',
    fontSize: 12,
    lineHeight: 16,
  },
  buttons: {
    flexDirection: 'row',
    gap: Spacing.two,
    justifyContent: 'flex-end',
    marginTop: Spacing.two,
  },
  diffBox: { marginTop: Spacing.three, borderRadius: 12, padding: Spacing.two },
  diff: { fontFamily: 'Menlo', fontSize: 11, lineHeight: 15 },
});
