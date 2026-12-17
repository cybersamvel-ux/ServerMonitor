import { useEffect, useState } from 'react';
import { Platform } from 'react-native';
import Purchases, { LOG_LEVEL, type CustomerInfo } from 'react-native-purchases';
import RevenueCatUI, { PAYWALL_RESULT } from 'react-native-purchases-ui';

/**
 * RevenueCat — in-app purchases and subscriptions (StoreKit / Google Play Billing).
 *
 * Public SDK keys come from env (they are meant to ship in the app, but keep them
 * out of git): EXPO_PUBLIC_REVENUECAT_IOS_KEY / EXPO_PUBLIC_REVENUECAT_ANDROID_KEY.
 * Without a key for the platform, purchases stay disabled and the app works as free.
 */
export const PRO_ENTITLEMENT = 'pro';

const API_KEY = Platform.select({
  ios: process.env.EXPO_PUBLIC_REVENUECAT_IOS_KEY,
  android: process.env.EXPO_PUBLIC_REVENUECAT_ANDROID_KEY,
});

let configured = false;

export function purchasesEnabled() {
  return configured;
}

/** Call once at startup. Safe to call without keys (no-op). */
export function initPurchases() {
  if (configured || !API_KEY) return;
  try {
    if (__DEV__) Purchases.setLogLevel(LOG_LEVEL.WARN);
    Purchases.configure({ apiKey: API_KEY });
    configured = true;
  } catch (e) {
    console.warn('RevenueCat init failed', e);
  }
}

const hasPro = (info: CustomerInfo) => info.entitlements.active[PRO_ENTITLEMENT] != null;

/** `null` while unknown; `false` when purchases are disabled. */
export function useIsPro(): boolean | null {
  const [pro, setPro] = useState<boolean | null>(configured ? null : false);

  useEffect(() => {
    if (!configured) return;
    let cancelled = false;
    const listener = (info: CustomerInfo) => !cancelled && setPro(hasPro(info));
    Purchases.getCustomerInfo().then(listener, () => !cancelled && setPro(false));
    Purchases.addCustomerInfoUpdateListener(listener);
    return () => {
      cancelled = true;
      Purchases.removeCustomerInfoUpdateListener(listener);
    };
  }, []);

  return pro;
}

/** Shows the RevenueCat paywall unless the user already has Pro. Returns true if Pro after. */
export async function showPaywall(): Promise<boolean> {
  if (!configured) return false;
  const result = await RevenueCatUI.presentPaywallIfNeeded({
    requiredEntitlementIdentifier: PRO_ENTITLEMENT,
  });
  return (
    result === PAYWALL_RESULT.PURCHASED ||
    result === PAYWALL_RESULT.RESTORED ||
    result === PAYWALL_RESULT.NOT_PRESENTED
  );
}

export async function restorePurchases(): Promise<boolean> {
  if (!configured) return false;
  return hasPro(await Purchases.restorePurchases());
}
