import { File, Paths } from 'expo-file-system';
import * as Sharing from 'expo-sharing';
import { useMemo, useRef, useState } from 'react';
import {
  Modal,
  PixelRatio,
  Platform,
  Pressable,
  ScrollView,
  Share,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import Svg, { G, Path, Rect, Text as SvgText } from 'react-native-svg';

import { Button } from '@/components/button';
import { ThemedText } from '@/components/themed-text';
import { ErrorText } from '@/components/ui';
import { ALL_ORIENTATIONS, MaxContentWidth } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';
import { reportFileName, reportPicture, reportText, type Report, type Shape } from '@/lib/report';

/** Width of the sent picture in pixels: sharp on any phone, small enough for a messenger. */
const PIXELS = 1200;

/** Shows the report as it will be sent, and sends it as a picture or as text. */
export function ReportShare({
  report,
  visible,
  onClose,
}: {
  report: Report;
  visible: boolean;
  onClose: () => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const { width: screen } = useWindowDimensions();
  const svg = useRef<Svg>(null);
  const picture = useMemo(() => reportPicture(report), [report]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const shownW = Math.min(screen, MaxContentWidth) - 32;

  const draw = () =>
    new Promise<string>((resolve, reject) => {
      const failed = () =>
        reject(new Error(tr('Не получилось нарисовать отчёт', 'Could not draw the report')));
      if (!svg.current) return failed();
      const timer = setTimeout(failed, 8000);
      // iOS draws in points and multiplies by the screen's scale itself.
      const w = Platform.OS === 'ios' ? Math.round(PIXELS / PixelRatio.get()) : PIXELS;
      svg.current.toDataURL(
        (b64?: string) => {
          clearTimeout(timer);
          if (b64) resolve(b64);
          else failed();
        },
        { width: w, height: Math.round((w * picture.height) / picture.width) },
      );
    });

  const sendPicture = async () => {
    setBusy(true);
    setError(null);
    try {
      const b64 = await draw();
      const file = new File(Paths.cache, reportFileName(report.name, report.now));
      if (file.exists) file.delete();
      file.create();
      await file.write(b64.replace(/\s/g, ''), { encoding: 'base64' });
      await Sharing.shareAsync(file.uri, {
        mimeType: 'image/png',
        UTI: 'public.png',
        dialogTitle: tr('Отчёт о сервере', 'Server report'),
      });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  };

  const sendText = async () => {
    setError(null);
    try {
      await Share.share({ message: reportText(report) });
    } catch (e) {
      setError(e);
    }
  };

  const close = () => {
    setError(null);
    onClose();
  };

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle="pageSheet"
      supportedOrientations={ALL_ORIENTATIONS}
      onRequestClose={close}>
      <View style={[styles.sheet, { backgroundColor: theme.background }]}>
        <View style={styles.bar}>
          <ThemedText style={styles.title}>{tr('Отправить отчёт', 'Send the report')}</ThemedText>
          <Pressable onPress={close} hitSlop={10} accessibilityRole="button">
            <ThemedText style={{ color: theme.accent, fontWeight: '600' }}>
              {tr('Закрыть', 'Close')}
            </ThemedText>
          </Pressable>
        </View>
        <ScrollView style={styles.sheet} contentContainerStyle={styles.content}>
          <View style={[styles.paper, { borderColor: theme.border }]}>
            <Svg
              ref={svg}
              width={shownW}
              height={(shownW * picture.height) / picture.width}
              viewBox={`0 0 ${picture.width} ${picture.height}`}>
              {picture.shapes.map((s, i) => (
                <Drawn key={i} shape={s} />
              ))}
            </Svg>
          </View>
        </ScrollView>
        <View
          style={[
            styles.actions,
            { borderTopColor: theme.border, paddingBottom: Math.max(16, insets.bottom) },
          ]}>
          <ErrorText error={error} />
          <Button
            title={tr('Отправить картинкой', 'Send as a picture')}
            loading={busy}
            onPress={() => void sendPicture()}
          />
          <Button
            title={tr('Отправить текстом', 'Send as text')}
            variant="secondary"
            disabled={busy}
            onPress={() => void sendText()}
          />
        </View>
      </View>
    </Modal>
  );
}

function Drawn({ shape: s }: { shape: Shape }) {
  if (s.t === 'rect')
    return (
      <Rect
        x={s.x}
        y={s.y}
        width={s.w}
        height={s.h}
        rx={s.r ?? 0}
        fill={s.fill}
        fillOpacity={s.o ?? 1}
      />
    );
  if (s.t === 'path')
    return (
      <G x={s.x} y={s.y}>
        <Path
          d={s.d}
          fill={s.fill ?? 'none'}
          fillOpacity={s.o ?? 1}
          stroke={s.stroke ?? 'none'}
          strokeOpacity={s.o ?? 1}
          strokeWidth={1.5}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
      </G>
    );
  return (
    <SvgText
      x={s.x}
      y={s.y}
      fontSize={s.size}
      fontWeight={s.bold ? '700' : '400'}
      fill={s.fill}
      textAnchor={s.anchor ?? 'start'}>
      {s.s}
    </SvgText>
  );
}

const styles = StyleSheet.create({
  sheet: { flex: 1 },
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 14,
  },
  title: { fontWeight: '600', fontSize: 17, lineHeight: 22 },
  content: { alignItems: 'center', paddingHorizontal: 16, paddingBottom: 24 },
  paper: { borderRadius: 14, borderWidth: StyleSheet.hairlineWidth, overflow: 'hidden' },
  actions: {
    gap: 10,
    paddingHorizontal: 16,
    paddingTop: 12,
    borderTopWidth: StyleSheet.hairlineWidth,
    width: '100%',
    maxWidth: MaxContentWidth,
    alignSelf: 'center',
  },
});
