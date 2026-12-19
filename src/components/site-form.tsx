import { useState } from 'react';
import { KeyboardAvoidingView, Modal, Platform, ScrollView, StyleSheet, View } from 'react-native';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { ErrorText, Input } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth, Spacing } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import type { Site, SiteResult } from '@/lib/sites';
import { normalizeUrl } from '@/lib/sites';

type Draft = { url: string; keyword?: string };

/** Adding or changing one site: the address is tried from the server before it is saved. */
export function SiteForm({
  site,
  taken,
  check,
  onSave,
  onClose,
}: {
  /** The one being changed; none = a new one. */
  site?: Site;
  taken: (d: Draft) => boolean;
  check: (d: Draft) => Promise<SiteResult>;
  onSave: (d: Draft) => Promise<void>;
  onClose: () => void;
}) {
  const theme = useTheme();
  const [url, setUrl] = useState(site?.url ?? '');
  const [keyword, setKeyword] = useState(site?.keyword ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  // The address just tried didn't work: saving it again is the user's own decision.
  const [failed, setFailed] = useState<{ draft: string; why: string } | null>(null);

  const submit = async () => {
    const u = normalizeUrl(url);
    setError(null);
    if (!u) {
      setError(
        tr(
          'Введите адрес сайта, например example.com или https://example.com/health',
          'Enter a site address, e.g. example.com or https://example.com/health',
        ),
      );
      return;
    }
    const draft: Draft = { url: u, keyword: keyword.trim() || undefined };
    if (taken(draft)) {
      setError(tr('Этот сайт уже проверяется.', 'This site is already being checked.'));
      return;
    }
    const key = JSON.stringify(draft);
    setBusy(true);
    try {
      if (failed?.draft !== key) {
        const r = await check(draft);
        if (!r.ok) {
          setFailed({ draft: key, why: r.error ?? tr('ошибка', 'error') });
          return;
        }
      }
      await onSave(draft);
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
      onRequestClose={onClose}>
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        style={[styles.flex, { backgroundColor: theme.background }]}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <ThemedText style={styles.title}>
            {site ? tr('Изменить сайт', 'Edit site') : tr('Новый сайт', 'New site')}
          </ThemedText>
          <View style={styles.field}>
            <ThemedText style={styles.label}>{tr('Адрес', 'Address')}</ThemedText>
            <Input
              value={url}
              onChangeText={(v) => {
                setUrl(v);
                setFailed(null);
              }}
              placeholder="example.com"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              autoFocus={!site}
              editable={!busy}
            />
          </View>
          <View style={styles.field}>
            <ThemedText style={styles.label}>
              {tr('Текст на странице, необязательно', 'Text on the page, optional')}
            </ThemedText>
            <Input
              value={keyword}
              onChangeText={(v) => {
                setKeyword(v);
                setFailed(null);
              }}
              placeholder={tr('Например, «Корзина»', 'For example, “Cart”')}
              autoCorrect={false}
              editable={!busy}
            />
            <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
              {tr(
                'Если текст пропадёт, например вместо магазина откроется заглушка, придёт уведомление.',
                'If the text disappears, say a placeholder opens instead of the shop, you get an alert.',
              )}
            </ThemedText>
          </View>
          {failed && (
            <View style={[styles.warning, { backgroundColor: theme.backgroundElement }]}>
              <ThemedText style={[styles.label, { color: theme.danger }]}>
                {tr(`Сайт не открылся: ${failed.why}`, `The site didn't open: ${failed.why}`)}
              </ThemedText>
              <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
                {tr(
                  'Проверьте адрес. Если сайт сейчас и правда не работает, его всё равно можно сохранить: агент будет проверять его дальше.',
                  'Check the address. If the site really is down now, you can save it anyway: the agent will keep checking it.',
                )}
              </ThemedText>
            </View>
          )}
          <ErrorText error={error} />
          <Button
            title={
              failed
                ? tr('Всё равно сохранить', 'Save anyway')
                : site
                  ? tr('Сохранить', 'Save')
                  : tr('Проверить и добавить', 'Check and add')
            }
            loading={busy}
            disabled={!url.trim()}
            onPress={() => void submit()}
          />
          <Button
            title={tr('Отмена', 'Cancel')}
            variant="secondary"
            disabled={busy}
            onPress={onClose}
          />
          <ThemedText style={[styles.small, { color: theme.textSecondary }]}>
            {tr(
              'Сайт работает, если отвечает за 10 секунд без ошибки. Перенаправления учитываются.',
              'A site is up if it answers within 10 seconds without an error. Redirects are followed.',
            )}
          </ThemedText>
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
  label: { fontSize: 15, lineHeight: 20, fontWeight: '500' },
  small: { fontSize: 13, lineHeight: 18 },
  warning: { borderRadius: 12, padding: 14, gap: 4 },
});
