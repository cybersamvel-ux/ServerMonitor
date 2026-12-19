import { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';

import { notify } from '@/components/ui';
import { confirmInsurance, forgetInsurance, undoInsured, useInsurance } from '@/lib/access-guard';
import { tr } from '@/lib/i18n';
import { getServer, type Server } from '@/lib/servers';

/** Over the terminal while access insurance is on: the time left, keep or undo. */
export function InsuranceBar({ serverId }: { serverId: string }) {
  const x = useInsurance(serverId);
  return x ? <Bar key={x.token} serverId={serverId} until={x.until} /> : null;
}

function Bar({ serverId, until }: { serverId: string; until: number }) {
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const left = Math.max(0, Math.ceil((until - now) / 1000));
  useEffect(() => {
    if (left || busy) return;
    forgetInsurance(serverId);
    notify(
      tr('Страховка сработала', 'Insurance went off'),
      tr(
        'Изменения не подтвердили вовремя, и сервер вернул настройки доступа как были.',
        'The changes weren’t confirmed in time, so the server put the access settings back.',
      ),
    );
  }, [left, busy, serverId]);

  const run = async (work: (s: Server) => Promise<void>) => {
    const s = getServer(serverId);
    if (!s || busy) return;
    setBusy(true);
    try {
      await work(s);
    } catch (e) {
      notify(tr('Не получилось', 'Didn’t work'), e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <View style={styles.bar}>
      <Text style={styles.text} numberOfLines={2}>
        {`${tr('Страховка доступа', 'Access insurance')} ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`}
      </Text>
      {busy ? (
        <ActivityIndicator color="#e8eaed" />
      ) : (
        <>
          <Pressable hitSlop={8} onPress={() => void run(undoInsured)}>
            <Text style={[styles.link, styles.undo]}>{tr('Вернуть', 'Undo')}</Text>
          </Pressable>
          <Pressable hitSlop={8} onPress={() => void run(confirmInsurance)}>
            <Text style={[styles.link, styles.keep]}>{tr('Всё работает', 'It works')}</Text>
          </Pressable>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 18,
    paddingHorizontal: 14,
    paddingVertical: 9,
    backgroundColor: '#2b3038',
  },
  text: { flex: 1, color: '#e8eaed', fontSize: 14, lineHeight: 19, fontVariant: ['tabular-nums'] },
  link: { fontSize: 14, lineHeight: 19, fontWeight: '600' },
  undo: { color: '#FF9F0A' },
  keep: { color: '#30D158' },
});
