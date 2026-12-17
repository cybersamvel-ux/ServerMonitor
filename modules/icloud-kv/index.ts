import { requireOptionalNativeModule } from 'expo';

type ICloudKvModule = {
  isAvailable(): boolean;
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
  synchronize(): boolean;
  addListener(event: 'onChange', listener: (e: { keys: string[] }) => void): { remove(): void };
};

/** null on Android, web, and in builds made before this module was added. */
export const ICloudKv = requireOptionalNativeModule<ICloudKvModule>('ICloudKv');
