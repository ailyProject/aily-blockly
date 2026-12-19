import type { AuthCreditSnapshot } from '@core/auth/public-api';

export function isProCreditPlan(plan: string | null | undefined): boolean {
  return /^pro(?:$|[_+ -])/i.test(plan?.trim() ?? '');
}

export function formatCreditQuota(
  snapshot: AuthCreditSnapshot | null,
  locale?: string,
  subscriptionPlan?: string | null,
): string {
  // Product display policy only. The ledger and server admission remain finite.
  if (isProCreditPlan(snapshot?.subscription_plan ?? subscriptionPlan)) return '\u267e\ufe0f';
  if (!snapshot) return '--';
  const format = (micros: number, maximumFractionDigits: number) =>
    (micros / 1_000_000).toLocaleString(locale, { maximumFractionDigits });
  const available = format(snapshot.available_micros, 3);
  const granted = snapshot.included_granted_micros;
  return granted === null
    ? `${available} Credit`
    : `${available}/${format(granted, 6)} Credit`;
}
