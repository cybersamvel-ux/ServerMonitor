/**
 * Home Screen widget: server status, problems first.
 *
 * Runs in the widget's own JS runtime: the function may use only its props
 * and @expo/ui components — no app imports, no module-level values, no hooks.
 * Texts arrive already translated from the app (src/lib/widget-data.ts).
 */
import { HStack, Spacer, Text, VStack } from '@expo/ui/swift-ui';
import {
  containerBackground,
  font,
  foregroundStyle,
  frame,
  lineLimit,
  widgetURL,
} from '@expo/ui/swift-ui/modifiers';
import { createWidget, type WidgetEnvironment } from 'expo-widgets';

export type WidgetSeverity = 'ok' | 'warn' | 'critical' | 'offline' | 'unknown';

export type ServersWidgetProps = {
  rows: { id: string; name: string; sev: WidgetSeverity; text: string }[];
  problems: number;
  total: number;
  /** "Всё в порядке" / "All good" */
  okLabel: string;
  /** "3 проблемы" / "3 problems" */
  problemsLabel: string;
  /** "Добавьте сервер в приложении" */
  emptyLabel: string;
  /** "Серверы" */
  title: string;
  /** ms; 0 = never updated */
  updatedAt: number;
};

const ServersWidget = (props: ServersWidgetProps, env: WidgetEnvironment) => {
  'widget';
  const color = (s: WidgetSeverity) =>
    s === 'offline' || s === 'critical'
      ? '#FF3B30'
      : s === 'warn'
        ? '#FF9500'
        : s === 'ok'
          ? '#34C759'
          : '#8E8E93';
  const family = env.widgetFamily ?? 'systemSmall';
  const bg = containerBackground({ type: 'material', material: 'regular' }, 'widget');
  const head = props.problems > 0 ? props.problemsLabel : props.okLabel;
  const headColor = props.problems > 0 ? '#FF3B30' : '#34C759';
  const firstProblem = props.rows.find((r) => r.sev !== 'ok' && r.sev !== 'unknown');
  const link =
    props.problems === 1 && firstProblem
      ? `servermonitor://server/${firstProblem.id}`
      : 'servermonitor://';

  if (family === 'accessoryInline') {
    return <Text modifiers={[widgetURL(link)]}>{`${props.title}: ${head}`}</Text>;
  }
  if (family === 'accessoryCircular') {
    return (
      <VStack spacing={0} modifiers={[widgetURL(link)]}>
        <Text modifiers={[font({ size: 22, weight: 'bold' })]}>
          {props.problems > 0 ? String(props.problems) : '✓'}
        </Text>
        <Text modifiers={[font({ size: 10 })]}>{`${props.total}`}</Text>
      </VStack>
    );
  }
  if (family === 'accessoryRectangular') {
    return (
      <VStack alignment="leading" spacing={1} modifiers={[widgetURL(link)]}>
        <Text modifiers={[font({ textStyle: 'headline' })]}>{head}</Text>
        {props.rows.slice(0, 2).map((r) => (
          <Text key={r.id} modifiers={[font({ size: 12 }), lineLimit(1)]}>
            {r.text ? `${r.name} · ${r.text}` : r.name}
          </Text>
        ))}
      </VStack>
    );
  }

  if (props.total === 0) {
    return (
      <VStack alignment="leading" spacing={4} modifiers={[bg, widgetURL(link)]}>
        <Text modifiers={[font({ textStyle: 'headline' })]}>{props.title}</Text>
        <Text modifiers={[font({ size: 13 }), foregroundStyle('secondary')]}>
          {props.emptyLabel}
        </Text>
      </VStack>
    );
  }

  if (family === 'systemSmall') {
    return (
      <VStack alignment="leading" spacing={6} modifiers={[bg, widgetURL(link)]}>
        <Text modifiers={[font({ size: 13, weight: 'semibold' }), foregroundStyle('secondary')]}>
          {props.title}
        </Text>
        <Text modifiers={[font({ size: 34, weight: 'bold' }), foregroundStyle(headColor)]}>
          {props.problems > 0 ? String(props.problems) : String(props.total)}
        </Text>
        <Text modifiers={[font({ size: 13, weight: 'medium' }), lineLimit(2)]}>{head}</Text>
        <Spacer />
        {firstProblem ? (
          <Text modifiers={[font({ size: 11 }), foregroundStyle('secondary'), lineLimit(1)]}>
            {firstProblem.name}
          </Text>
        ) : null}
      </VStack>
    );
  }

  const max = family === 'systemMedium' ? 4 : family === 'systemExtraLarge' ? 12 : 9;
  const shown = props.rows.slice(0, max);
  return (
    <VStack alignment="leading" spacing={5} modifiers={[bg, widgetURL(link)]}>
      <HStack spacing={6}>
        <Text modifiers={[font({ size: 14, weight: 'semibold' })]}>{props.title}</Text>
        <Spacer />
        <Text modifiers={[font({ size: 12, weight: 'medium' }), foregroundStyle(headColor)]}>
          {head}
        </Text>
      </HStack>
      {shown.map((r) => (
        <HStack key={r.id} spacing={6}>
          <Text modifiers={[font({ size: 10 }), foregroundStyle(color(r.sev))]}>●</Text>
          <Text modifiers={[font({ size: 13, weight: 'medium' }), lineLimit(1)]}>{r.name}</Text>
          <Spacer />
          <Text
            modifiers={[
              font({ size: 12 }),
              foregroundStyle(r.sev === 'ok' ? 'secondary' : color(r.sev)),
              lineLimit(1),
            ]}>
            {r.text}
          </Text>
        </HStack>
      ))}
      <Spacer />
      {props.rows.length > shown.length ? (
        <Text modifiers={[font({ size: 11 }), foregroundStyle('secondary')]}>
          {`+${props.rows.length - shown.length}`}
        </Text>
      ) : null}
      {props.updatedAt > 0 ? (
        <Text
          date={new Date(props.updatedAt)}
          dateStyle="relative"
          modifiers={[
            font({ size: 10 }),
            foregroundStyle('secondary'),
            frame({ maxWidth: 10000, alignment: 'trailing' }),
          ]}
        />
      ) : null}
    </VStack>
  );
};

export default createWidget<ServersWidgetProps>('ServersWidget', ServersWidget, {
  rows: [],
  problems: 0,
  total: 0,
  okLabel: 'OK',
  problemsLabel: '',
  emptyLabel: 'ServerMonitor',
  title: 'ServerMonitor',
  updatedAt: 0,
});
