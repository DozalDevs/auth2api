/**
 * The last part of the ChatGPT account's 5-hour limit is kept for Victor's organization (#20615): once the account
 * has used this much, test callers (`dev/...`: CI jobs and agents) are refused until the limit resets. Production
 * callers are never refused here.
 */
export const DEV_HOLD_AT_PERCENT = 70;

export interface FiveHourUsage {
  fiveHourUsedPercent?: number | null;
  fiveHourResetsAt?: string | null;
}

/*
 * The label is set by the client, like every caller label the go-ahead guard reads: this stops our own test runs
 * crowding production out, not a forged label. An account with no usage reading holds nothing, so a failed read
 * never stops all testing.
 */

/** The refusal for this caller, or null. Held only while every account is at the line and its reset is still ahead. */
export function fiveHourHold(
  caller: string | undefined,
  accounts: FiveHourUsage[],
  now: number,
): { until: string; message: string } | null {
  if (!caller?.startsWith("dev/") || accounts.length === 0) return null;
  const resets: number[] = [];
  for (const account of accounts) {
    const reset = Date.parse(account.fiveHourResetsAt ?? "");
    if (
      (account.fiveHourUsedPercent ?? 0) < DEV_HOLD_AT_PERCENT ||
      !(reset > now)
    )
      return null;
    resets.push(reset);
  }
  const until = new Date(Math.min(...resets)).toISOString();
  return {
    until,
    message: `This shared relay is full for tests until about ${until.slice(0, 10)} ${until.slice(11, 16)} UTC: ${DEV_HOLD_AT_PERCENT}% of the account's 5-hour limit is used and the rest is kept for production. Stop here and try again after ${until.slice(11, 16)} UTC.`,
  };
}
