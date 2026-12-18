import { router } from 'expo-router';
import { useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';

import { SearchResults } from '@/components/search-results';
import { ThemedText } from '@/components/themed-text';
import { Input } from '@/components/ui';
import { MaxContentWidth, Spacing } from '@/constants/theme';
import { useHeaderInset } from '@/components/screen';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';

/** App-wide search (⌘K, the app icon's quick action, Settings). */
export default function SearchScreen() {
  const inset = useHeaderInset();
  const theme = useTheme();
  const [query, setQuery] = useState('');
  return (
    <ScrollView
      style={{ backgroundColor: theme.background }}
      contentContainerStyle={[styles.content, inset.padTop ? { paddingTop: inset.padTop } : null]}
      {...inset.scrollProps}
      keyboardShouldPersistTaps="handled"
      keyboardDismissMode="on-drag">
      <Input
        autoFocus
        value={query}
        onChangeText={setQuery}
        placeholder={tr('Серверы, инструменты, настройки…', 'Servers, tools, settings…')}
        returnKeyType="search"
        clearButtonMode="while-editing"
      />
      {query.trim() ? (
        <SearchResults query={query} onOpen={() => router.back()} />
      ) : (
        <View style={styles.hint}>
          <ThemedText style={{ color: theme.textSecondary, textAlign: 'center' }}>
            {tr(
              'Например: «docker прод», «уведомления», «логи», «импорт».',
              'For example: “docker prod”, “notifications”, “logs”, “import”.',
            )}
          </ThemedText>
        </View>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: {
    padding: Spacing.three,
    gap: Spacing.three,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
  hint: { padding: 24 },
});
