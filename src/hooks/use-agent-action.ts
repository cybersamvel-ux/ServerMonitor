import { tr } from '@/lib/i18n';
import * as Haptics from 'expo-haptics';
import { Platform } from 'react-native';

import { confirmAction, notify } from '@/components/ui';
import { runAgent } from '@/lib/agent';
import { useBusyState } from '@/lib/refresh-tracker';
import { getServer } from '@/lib/servers';

type RunOptions = {
  /** Ask before running: [title, message]. */
  confirm?: [string, string];
  onDone?: () => void;
};

/** Runs a root-level agent command with confirmation, busy state and haptics. */
export function useAgentAction(serverId: string | undefined) {
  // Stays on until the screen has reloaded after the action (see useBusyState).
  const [busy, setBusy] = useBusyState<string | null>(null);

  const run = async (args: string[], opts: RunOptions = {}) => {
    const server = serverId ? getServer(serverId) : undefined;
    if (!server || busy) return false;
    if (opts.confirm && !(await confirmAction(opts.confirm[0], opts.confirm[1], tr('Да', 'Yes'))))
      return false;
    setBusy(args.join(' '));
    try {
      await runAgent(server, args, { root: true });
      if (Platform.OS !== 'web')
        Haptics.notificationAsync(Haptics.NotificationFeedbackType.Success);
      opts.onDone?.();
      return true;
    } catch (e) {
      if (Platform.OS !== 'web') Haptics.notificationAsync(Haptics.NotificationFeedbackType.Error);
      notify(tr('Не получилось', "Didn't work"), e instanceof Error ? e.message : String(e));
      return false;
    } finally {
      setBusy(null);
    }
  };

  return { run, busy };
}
