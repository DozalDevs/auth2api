/**
 * The last part of the ChatGPT account's limits is kept for Victor's organization (#20615): once the account has used
 * this much of its 5-hour or weekly limit, test callers (`dev/...`: CI jobs and agents) are refused until that limit
 * resets. Production callers are never refused here.
 */
export const DEV_HOLD_AT_PERCENT = 70;
export const DEV_HOLD_AT_WEEKLY_PERCENT = 80;

export interface AccountUsage {
  fiveHourUsedPercent?: number | null;
  fiveHourResetsAt?: string | null;
  weeklyUsedPercent?: number | null;
  weeklyResetsAt?: string | null;
}

/*
 * The label is set by the client, like every caller label the go-ahead guard reads: this stops our own test runs
 * crowding production out, not a forged label. An account with no usage reading holds nothing, so a failed read
 * never stops all testing.
 */

/** When the account is free of both lines again, or null when it is under them now. */
function heldUntil(account: AccountUsage, now: number): number | null {
  const resets = [
    [
      account.fiveHourUsedPercent,
      account.fiveHourResetsAt,
      DEV_HOLD_AT_PERCENT,
    ],
    [
      account.weeklyUsedPercent,
      account.weeklyResetsAt,
      DEV_HOLD_AT_WEEKLY_PERCENT,
    ],
  ] as const;
  const held = resets
    .filter(([used, , line]) => (used ?? 0) >= line)
    .map(([, resetsAt]) => Date.parse(resetsAt ?? ""))
    .filter((reset) => reset > now);
  return held.length ? Math.max(...held) : null;
}

/** The refusal for this caller, or null. Held only while every account is at a line with its reset still ahead. */
export function usageHold(
  caller: string | undefined,
  accounts: AccountUsage[],
  now: number,
): { until: string; message: string } | null {
  if (!caller?.startsWith("dev/") || accounts.length === 0) return null;
  const resets: number[] = [];
  for (const account of accounts) {
    const reset = heldUntil(account, now);
    if (reset === null) return null;
    resets.push(reset);
  }
  const until = new Date(Math.min(...resets)).toISOString();
  const when = `${until.slice(0, 10)} ${until.slice(11, 16)} UTC`;
  return {
    until,
    message: `This shared relay is full for tests until about ${when}: the ChatGPT account is close to its limit and the rest is kept for production. Stop here and try again after that.`,
  };
}
