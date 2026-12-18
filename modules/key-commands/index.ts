import { requireOptionalNativeModule } from 'expo';

export type KeyCommand = {
  id: string;
  title: string;
  /** A character, or escape / up / down / left / right / tab / enter. */
  input: string;
  modifiers: ('cmd' | 'shift' | 'alt' | 'ctrl')[];
};

type KeyCommandsModule = {
  setCommands(items: KeyCommand[]): void;
  addListener(event: 'onKeyCommand', listener: (e: { id: string }) => void): { remove(): void };
};

/** null on Android, web, and in builds made before this module was added. */
export const KeyCommands = requireOptionalNativeModule<KeyCommandsModule>('KeyCommands');
