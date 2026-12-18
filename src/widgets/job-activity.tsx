/**
 * Live Activity for long server operations (package upgrades, Docker and
 * agent installs, reboots): Lock Screen banner and Dynamic Island.
 *
 * Like the widget, the layout runs in its own runtime: props and @expo/ui only.
 */
import { HStack, ProgressView, Spacer, Text, VStack } from '@expo/ui/swift-ui';
import {
  activityBackgroundTint,
  font,
  foregroundStyle,
  lineLimit,
  padding,
} from '@expo/ui/swift-ui/modifiers';
import { createLiveActivity } from 'expo-widgets';

export type JobActivityProps = {
  /** "Обновление пакетов" */
  title: string;
  server: string;
  /** Last log line / current step. */
  step: string;
  state: 'running' | 'ok' | 'fail';
  /** "Готово" / "Ошибка" — final label in the app's language. */
  stateLabel: string;
  /** ms */
  startedAt: number;
  /** 0..1 when known (e.g. 3 of 5 servers), otherwise -1. */
  progress: number;
  /** 'alert': a server is down (red, the timer counts the downtime). */
  kind?: 'job' | 'alert';
};

const JobActivity = (props: JobActivityProps) => {
  'widget';
  const alert = props.kind === 'alert';
  const tint =
    props.state === 'fail' || (alert && props.state === 'running')
      ? '#FF3B30'
      : props.state === 'ok'
        ? '#34C759'
        : '#0A84FF';
  const icon =
    alert && props.state === 'running'
      ? '!'
      : props.state === 'fail'
        ? '✕'
        : props.state === 'ok'
          ? '✓'
          : '⋯';
  const elapsed =
    props.state === 'running' ? (
      <Text
        timerInterval={{
          lower: new Date(props.startedAt),
          upper: new Date(props.startedAt + 86_400_000),
        }}
        countsDown={false}
        modifiers={[font({ size: 13, design: 'monospaced' }), foregroundStyle('secondary')]}
      />
    ) : (
      <Text modifiers={[font({ size: 13, weight: 'semibold' }), foregroundStyle(tint)]}>
        {props.stateLabel}
      </Text>
    );
  const bar =
    props.state === 'running' ? (
      <ProgressView value={props.progress >= 0 ? props.progress : null} />
    ) : null;
  return {
    banner: (
      <VStack
        alignment="leading"
        spacing={6}
        modifiers={[padding({ all: 14 }), activityBackgroundTint(null)]}>
        <HStack spacing={6}>
          <Text modifiers={[font({ size: 15, weight: 'semibold' }), lineLimit(1)]}>
            {props.title}
          </Text>
          <Spacer />
          {elapsed}
        </HStack>
        <Text modifiers={[font({ size: 13 }), foregroundStyle('secondary'), lineLimit(1)]}>
          {props.server}
        </Text>
        <Text modifiers={[font({ size: 13, design: 'monospaced' }), lineLimit(2)]}>
          {props.step}
        </Text>
        {bar}
      </VStack>
    ),
    bannerSmall: (
      <HStack spacing={6} modifiers={[padding({ all: 10 })]}>
        <Text modifiers={[font({ size: 14, weight: 'bold' }), foregroundStyle(tint)]}>{icon}</Text>
        <VStack alignment="leading" spacing={2}>
          <Text modifiers={[font({ size: 13, weight: 'semibold' }), lineLimit(1)]}>
            {props.server}
          </Text>
          <Text modifiers={[font({ size: 12 }), foregroundStyle('secondary'), lineLimit(1)]}>
            {props.title}
          </Text>
        </VStack>
        <Spacer />
        {elapsed}
      </HStack>
    ),
    compactLeading: (
      <Text modifiers={[font({ size: 14, weight: 'bold' }), foregroundStyle(tint)]}>{icon}</Text>
    ),
    compactTrailing: <Text modifiers={[font({ size: 13 }), lineLimit(1)]}>{props.server}</Text>,
    minimal: (
      <Text modifiers={[font({ size: 14, weight: 'bold' }), foregroundStyle(tint)]}>{icon}</Text>
    ),
    expandedLeading: (
      <Text modifiers={[font({ size: 15, weight: 'semibold' }), lineLimit(1)]}>{props.server}</Text>
    ),
    expandedTrailing: elapsed,
    expandedBottom: (
      <VStack alignment="leading" spacing={4}>
        <Text modifiers={[font({ size: 13, weight: 'medium' })]}>{props.title}</Text>
        <Text modifiers={[font({ size: 12, design: 'monospaced' }), lineLimit(2)]}>
          {props.step}
        </Text>
        {bar}
      </VStack>
    ),
  };
};

export default createLiveActivity<JobActivityProps>('JobActivity', JobActivity);
