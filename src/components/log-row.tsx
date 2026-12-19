import { memo } from 'react';
import { Platform, Pressable, StyleSheet, View } from 'react-native';

import { ThemedText } from '@/components/themed-text';
import { useTheme } from '@/hooks/use-theme';
import { locale, pl, tr } from '@/lib/i18n';
import type { LogEntry, LogLevel } from '@/lib/log-parse';

const MONO = Platform.select({ ios: 'Menlo', default: 'monospace' });

const LEVEL_TAG: Record<LogLevel, string> = {
  error: 'ERR',
  warn: 'WRN',
  info: 'INF',
  debug: 'DBG',
};

function formatTime(ts: number) {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  const today = new Date();
  return d.toDateString() === today.toDateString()
    ? time
    : `${pad(d.getDate())}.${pad(d.getMonth() + 1)} ${time}`;
}

export const LogRow = memo(function LogRow({
  entry,
  needle,
  open,
  onPress,
  onCopy,
  mask,
  fontSize,
  source,
}: {
  /** Where the line came from (systemd unit), shown next to the time. */
  source?: string;
  entry: LogEntry;
  needle: string;
  open: boolean;
  /** Both get the entry: the same function for every row keeps rows from redrawing. */
  onPress: (e: LogEntry) => void;
  onCopy: (e: LogEntry) => void;
  mask: (s: string) => string;
  fontSize: number;
}) {
  const theme = useTheme();
  const color =
    entry.level === 'error'
      ? theme.danger
      : entry.level === 'warn'
        ? theme.warning
        : entry.level === 'debug'
          ? theme.textSecondary
          : undefined;
  const tint =
    entry.level === 'error'
      ? `${theme.danger}14`
      : entry.level === 'warn'
        ? `${theme.warning}14`
        : 'transparent';

  return (
    <Pressable
      onPress={() => onPress(entry)}
      onLongPress={() => onCopy(entry)}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? theme.backgroundSelected : tint },
      ]}>
      <View style={[styles.bar, { backgroundColor: color ?? 'transparent' }]} />
      <View style={styles.rowBody}>
        <View style={styles.meta}>
          {entry.ts != null && (
            <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
              {formatTime(entry.ts)}
            </ThemedText>
          )}
          {source ? (
            <ThemedText style={[styles.source, { color: theme.accent }]} numberOfLines={1}>
              {source}
            </ThemedText>
          ) : null}
          {entry.level && entry.level !== 'info' && (
            <ThemedText style={[styles.tag, { color }]}>{LEVEL_TAG[entry.level]}</ThemedText>
          )}
          {entry.more && (
            <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
              +{entry.more.length}{' '}
              {pl(entry.more.length, 'строка', 'строки', 'строк', 'line', 'lines')}
            </ThemedText>
          )}
        </View>
        <Highlighted
          text={mask(entry.message)}
          needle={needle}
          style={[
            styles.message,
            {
              fontSize,
              lineHeight: Math.round(fontSize * 1.36),
              color: entry.level === 'debug' ? theme.textSecondary : theme.text,
            },
          ]}
          lines={open ? undefined : 6}
        />
        {entry.fields && (
          <ThemedText
            style={[styles.fields, { color: theme.textSecondary }]}
            numberOfLines={open ? undefined : 2}>
            {entry.fields.map(([k, v]) => `${k}=${mask(v)}`).join('  ')}
          </ThemedText>
        )}
        {open && entry.more && (
          <ThemedText style={[styles.fields, { color: theme.textSecondary }]} selectable>
            {mask(entry.more.join('\n'))}
          </ThemedText>
        )}
        {open && (
          <View style={styles.rowActions}>
            <Pressable onPress={() => onCopy(entry)} hitSlop={6}>
              <ThemedText style={[styles.link, { color: theme.accent }]}>
                {tr('Скопировать', 'Copy')}
              </ThemedText>
            </Pressable>
            {entry.ts != null && (
              <ThemedText style={[styles.time, { color: theme.textSecondary }]}>
                {new Date(entry.ts).toLocaleString(locale)}
              </ThemedText>
            )}
          </View>
        )}
      </View>
    </Pressable>
  );
});

function Highlighted({
  text,
  needle,
  style,
  lines,
}: {
  text: string;
  needle: string;
  style: object;
  lines?: number;
}) {
  const theme = useTheme();
  if (!needle) {
    return (
      <ThemedText style={style} numberOfLines={lines}>
        {text}
      </ThemedText>
    );
  }
  const parts: { s: string; hit: boolean }[] = [];
  const low = text.toLowerCase();
  let i = 0;
  while (i < text.length) {
    const j = low.indexOf(needle, i);
    if (j < 0) {
      parts.push({ s: text.slice(i), hit: false });
      break;
    }
    if (j > i) parts.push({ s: text.slice(i, j), hit: false });
    parts.push({ s: text.slice(j, j + needle.length), hit: true });
    i = j + needle.length;
  }
  return (
    <ThemedText style={style} numberOfLines={lines}>
      {parts.map((p, k) =>
        p.hit ? (
          <ThemedText key={k} style={[style, { backgroundColor: `${theme.warning}55` }]}>
            {p.s}
          </ThemedText>
        ) : (
          p.s
        ),
      )}
    </ThemedText>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row' },
  bar: { width: 3 },
  rowBody: { flex: 1, paddingHorizontal: 12, paddingVertical: 6, gap: 2 },
  meta: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  time: { fontSize: 11, lineHeight: 14, fontFamily: MONO, fontVariant: ['tabular-nums'] },
  tag: { fontSize: 11, lineHeight: 14, fontFamily: MONO, fontWeight: '700' },
  message: { fontSize: 12.5, lineHeight: 17, fontFamily: MONO },
  fields: { fontSize: 11.5, lineHeight: 16, fontFamily: MONO },
  rowActions: { flexDirection: 'row', gap: 12, alignItems: 'center', marginTop: 4 },
  link: { fontSize: 13, lineHeight: 18, fontWeight: '600' },
  source: { fontSize: 11, lineHeight: 14, fontWeight: '600', flexShrink: 1 },
});
