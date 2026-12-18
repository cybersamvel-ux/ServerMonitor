import { useSafeAreaInsets } from 'react-native-safe-area-context';

/**
 * Left/right padding that clears the notch and rounded corners in landscape
 * (the scroll views don't adjust for them on their own).
 */
export function useSideInsets(base = 16) {
  const insets = useSafeAreaInsets();
  return { paddingLeft: Math.max(base, insets.left), paddingRight: Math.max(base, insets.right) };
}
