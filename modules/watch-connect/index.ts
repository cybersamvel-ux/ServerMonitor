import { requireOptionalNativeModule } from 'expo';

type WatchConnectModule = {
  isWatchAppInstalled(): boolean;
  updateSnapshot(json: string): boolean;
  addListener(event: 'onRefreshRequest', listener: () => void): { remove(): void };
};

/** null off iOS and in builds made before this module was added. */
export const WatchConnect = requireOptionalNativeModule<WatchConnectModule>('WatchConnect');
