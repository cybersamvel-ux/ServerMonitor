import { useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet } from 'react-native';

import { ListRow, ListSection } from '@/components/grouped-list';
import { Screen } from '@/components/screen';
import { ErrorText } from '@/components/ui';
import {
  checkFromPhone,
  countryRu,
  startWorldCheck,
  worldResults,
  type PhoneCheck,
  type WorldNode,
} from '@/lib/site-check';
import { durationText } from '@/lib/sites';
import { tr } from '@/lib/i18n';

/** A site checked from the phone and from several countries. */
export default function SiteCheckScreen() {
  const { url, keyword } = useLocalSearchParams<{ url: string; keyword?: string }>();
  const [phone, setPhone] = useState<PhoneCheck | null>(null);
  const [nodes, setNodes] = useState<WorldNode[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [round, setRound] = useState(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const gen = useRef(0);

  const run = useCallback(async () => {
    if (!url) return;
    const g = ++gen.current;
    setPhone(null);
    setNodes(null);
    setError(null);
    checkFromPhone(url, keyword || undefined).then((p) => gen.current === g && setPhone(p));
    try {
      const w = await startWorldCheck(url);
      if (gen.current !== g) return;
      setNodes(w.nodes);
      let list = w.nodes;
      // Nodes answer within a few seconds; poll up to ~25 s.
      for (let i = 0; i < 8; i++) {
        await new Promise<void>((r) => {
          timer.current = setTimeout(r, i === 0 ? 2500 : 3000);
        });
        if (gen.current !== g) return;
        list = await worldResults(w.id, list);
        if (gen.current !== g) return;
        setNodes(list);
        if (list.every((n) => n.result)) break;
      }
    } catch (e) {
      if (gen.current === g) setError(e);
    }
  }, [url, keyword]);

  useEffect(() => {
    const g = gen;
    const t = setTimeout(run, 0);
    return () => {
      clearTimeout(t);
      g.current++;
      if (timer.current) clearTimeout(timer.current);
    };
  }, [run, round]);

  const done = nodes?.filter((n) => n.result) ?? [];
  const okCount = done.filter((n) => n.result!.ok).length;

  return (
    <Screen refreshing={false} onRefresh={() => setRound((n) => n + 1)}>
      <ListSection header={tr('С этого телефона', 'From this phone')}>
        <ListRow
          icon={{ ios: 'iphone', android: 'smartphone', web: 'smartphone' }}
          iconColor={!phone ? '#8E8E93' : phone.ok ? '#34C759' : '#FF3B30'}
          title={url ?? ''}
          subtitle={
            !phone
              ? tr('проверяю…', 'checking…')
              : phone.error
                ? tr(`не открылся: ${phone.error}`, `didn’t open: ${phone.error}`)
                : tr(`код ${phone.status}`, `code ${phone.status}`) +
                  ` · ${durationText(phone.ms)}` +
                  (phone.keywordFound === false
                    ? tr(` · нет текста «${keyword}»`, ` · no text “${keyword}”`)
                    : '')
          }
          right={!phone ? <ActivityIndicator /> : undefined}
        />
      </ListSection>

      <ListSection
        header={
          nodes && done.length === nodes.length
            ? tr(
                `Из разных стран: открылся в ${okCount} из ${nodes.length}`,
                `From other countries: opened in ${okCount} of ${nodes.length}`,
              )
            : tr('Из разных стран', 'From other countries')
        }
        footer={tr(
          'Проверка через check-host.net: их серверы в разных странах открывают сайт. Помогает понять, сайт лежит для всех или недоступен только у вас (провайдер, блокировка). Текст на странице здесь не проверяется. Потяните вниз — проверить ещё раз.',
          'Checked via check-host.net: their servers in different countries open the site. This shows whether the site is down for everyone or only unreachable for you (ISP, blocking). Page text isn’t checked here. Pull down to check again.',
        )}>
        {!nodes && !error ? (
          <ActivityIndicator style={styles.inner} />
        ) : (
          nodes?.map((n) => (
            <ListRow
              key={n.node}
              icon={{ ios: 'globe.europe.africa.fill', android: 'public', web: 'public' }}
              iconColor={!n.result ? '#8E8E93' : n.result.ok ? '#34C759' : '#FF3B30'}
              title={`${countryRu(n.country)}${n.city ? `, ${n.city}` : ''}`}
              subtitle={
                !n.result
                  ? tr('проверяю…', 'checking…')
                  : n.result.code
                    ? `${tr('код', 'code')} ${n.result.code} · ${durationText(Math.round(n.result.seconds * 1000))}${n.result.ok ? '' : ` · ${n.result.message}`}`
                    : n.result.message
              }
              right={!n.result ? <ActivityIndicator /> : undefined}
            />
          ))
        )}
      </ListSection>
      <ErrorText error={error} />
    </Screen>
  );
}

const styles = StyleSheet.create({
  inner: { padding: 16 },
});
