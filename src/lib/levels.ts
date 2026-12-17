import { useTheme } from '@/hooks/use-theme';
import { tr } from '@/lib/i18n';

/*
 * One color scale for the whole app:
 *   green  — OK                (< 75 %)
 *   orange — high load         (75–89 %)
 *   red    — critical (≥ 90 %), no connection, a firing alert
 *   gray   — connecting / not checked yet
 */
export const WARN_PERCENT = 75;
export const CRITICAL_PERCENT = 90;

export type Level = 'ok' | 'warn' | 'critical';
export type Severity = Level | 'offline' | 'unknown';

export function levelOf(percent: number): Level {
  return percent >= CRITICAL_PERCENT ? 'critical' : percent >= WARN_PERCENT ? 'warn' : 'ok';
}

/** Most severe first. */
export const SEVERITY_ORDER: Severity[] = ['offline', 'critical', 'warn', 'ok', 'unknown'];

export const SEVERITY_LABEL: Record<Severity, string> = {
  ok: tr('в норме', 'ok'),
  warn: tr('нагрузка', 'high load'),
  critical: tr('критично', 'critical'),
  offline: tr('нет связи', 'offline'),
  unknown: tr('не проверено', 'not checked'),
};

export function useSeverityColor() {
  const theme = useTheme();
  return (s: Severity) =>
    s === 'ok'
      ? theme.success
      : s === 'warn'
        ? theme.warning
        : s === 'critical' || s === 'offline'
          ? theme.danger
          : theme.textSecondary;
}

/** Color for a 0..100 usage value. */
export function useLevelColor() {
  const color = useSeverityColor();
  return (percent: number) => color(levelOf(percent));
}
