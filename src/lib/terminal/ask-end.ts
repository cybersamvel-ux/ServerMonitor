import { Alert } from 'react-native';

import { showSheet } from '../action-sheet';
import { tr } from '../i18n';
import { closeSession, endTmux, type Session } from './sessions';

/**
 * Closing a tab: asks first when programs would stop with it, and for tmux whether to
 * leave the session on the server. `closed` runs once the tab is gone.
 */
export function askEnd(s: Session, name: string, closed?: () => void) {
  const close = () => {
    void closeSession(s.key);
    closed?.();
  };
  if (s.tmux && s.target.kind === 'host') {
    showSheet(
      name,
      tr(
        'Сеанс tmux может остаться на сервере вместе с программами: откройте терминал снова и вернётесь к нему.',
        'The tmux session can stay on the server with its programs: open the terminal again to get back to it.',
      ),
      [
        { text: tr('Закрыть, tmux оставить', 'Close, keep tmux'), run: close },
        {
          text: tr('Завершить tmux и программы', 'End tmux and its programs'),
          destructive: true,
          run: () =>
            void endTmux(s).then(closed, (e) =>
              Alert.alert(
                tr('Не удалось завершить tmux', 'Couldn’t end tmux'),
                e instanceof Error ? e.message : String(e),
              ),
            ),
        },
      ],
    );
    return;
  }
  if (s.state !== 'open') return close();
  Alert.alert(
    tr('Завершить сеанс?', 'End the session?'),
    tr(
      `${name}: оболочка закроется вместе с запущенными в ней программами.`,
      `${name}: the shell closes along with programs running in it.`,
    ),
    [
      { text: tr('Отмена', 'Cancel'), style: 'cancel' },
      { text: tr('Завершить', 'End'), style: 'destructive', onPress: close },
    ],
  );
}
