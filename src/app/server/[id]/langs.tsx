import { router, Stack, useLocalSearchParams } from 'expo-router';
import { useEffect, useState } from 'react';
import { StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ThemedText } from '@/components/themed-text';
import { Badge, ErrorText } from '@/components/ui';
import { Spacing } from '@/constants/theme';
import { tr } from '@/lib/i18n';
import {
  fetchLines,
  LANGS,
  LANGS_COMMAND,
  parseLangs,
  updateFor,
  type LangId,
  type Line,
} from '@/lib/langs';
import { onServerChanged } from '@/lib/site-events';
import { useShellQuery } from '@/lib/shell-query';

const parse = (r: { stdout: string }) => parseLangs(r.stdout);

/** Version lines of every language (endoflife.date), loaded once per screen. */
function useAllLines() {
  const [lines, setLines] = useState<Partial<Record<LangId, Line[]>>>({});
  useEffect(() => {
    let off = false;
    for (const l of LANGS)
      fetchLines(l.product).then(
        (x) => !off && setLines((s) => ({ ...s, [l.id]: x })),
        () => {},
      );
    return () => {
      off = true;
    };
  }, []);
  return lines;
}

/** Languages on the server: the main version of each, updates. */
export default function LangsScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const q = useShellQuery(id, LANGS_COMMAND, parse, { root: true });
  const lines = useAllLines();
  useEffect(
    () => onServerChanged('langs', (sid) => sid === id && q.refresh()),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [id],
  );

  return (
    <Screen refreshing={q.loading && !!q.data} onRefresh={q.refresh}>
      <Stack.Screen options={{ title: tr('Языки и версии', 'Languages') }} />
      <ThemedText type="small" themeColor="textSecondary" style={styles.pad}>
        {tr(
          'Несколько версий рядом в /opt/sm-lang, одна из них — основная: её получают SSH, cron и службы. Пакеты системы не трогаются.',
          'Several versions side by side in /opt/sm-lang, one of them the main one: SSH, cron and services get it. System packages are left alone.',
        )}
      </ThemedText>
      <ErrorText error={q.error} />
      {q.data && (
        <ListSection>
          {LANGS.map((l) => {
            const st = q.data!.langs[l.id];
            const main = st.versions.find((v) => v.isDefault);
            const managed = st.versions.filter((v) => v.managed);
            const upd =
              lines[l.id] && managed.some((v) => updateFor(l.id, v.version, lines[l.id]!));
            const sub = main
              ? [
                  tr(`основная ${main.version}`, `main ${main.version}`),
                  !main.managed && main.where,
                  managed.length > 1 && tr(`ещё ${managed.length - 1}`, `+${managed.length - 1}`),
                ]
                  .filter(Boolean)
                  .join(' · ')
              : managed.length
                ? tr(
                    `установлено: ${managed.map((v) => v.version).join(', ')}`,
                    `installed: ${managed.map((v) => v.version).join(', ')}`,
                  )
                : l.hint;
            return (
              <ListRow
                key={l.id}
                icon={{
                  ios: 'chevron.left.forwardslash.chevron.right',
                  android: 'code',
                  web: 'code',
                }}
                iconColor={l.color}
                title={l.title}
                subtitle={sub}
                right={
                  upd ? (
                    <Badge label={tr('обновление', 'update')} tone="warning" />
                  ) : !main && !managed.length ? (
                    <Badge label={tr('нет', 'none')} tone="muted" />
                  ) : undefined
                }
                chevron
                onPress={() =>
                  router.push({ pathname: '/server/[id]/lang', params: { id, lang: l.id } })
                }
              />
            );
          })}
        </ListSection>
      )}
    </Screen>
  );
}

const styles = StyleSheet.create({
  pad: { paddingHorizontal: Spacing.three },
});
