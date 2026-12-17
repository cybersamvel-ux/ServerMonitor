/**
 * Screens that pick shell commands by OS need the platform before their
 * first command. This waits for detection once (or gives up and lets the
 * screen run the Linux commands, as before detection existed).
 */
import { useEffect, useState } from 'react';

import { ensurePlatform, useServerPlatform, type ServerPlatform } from './platform';
import { getServer } from './servers';

export function usePlatformReady(id: string | undefined): {
  platform: ServerPlatform | undefined;
  ready: boolean;
} {
  const platform = useServerPlatform(id);
  const [tried, setTried] = useState(false);
  useEffect(() => {
    if (!id || platform) return;
    const s = getServer(id);
    if (!s) return;
    let alive = true;
    ensurePlatform(s)
      .catch(() => null)
      .finally(() => alive && setTried(true));
    return () => {
      alive = false;
    };
  }, [id, platform]);
  return { platform, ready: !!platform || tried };
}
