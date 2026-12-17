// In-app purchases are mobile-only.
export const PRO_ENTITLEMENT = 'pro';
export const purchasesEnabled = () => false;
export function initPurchases() {}
export function useIsPro(): boolean | null {
  return false;
}
export async function showPaywall() {
  return false;
}
export async function restorePurchases() {
  return false;
}
