/**
 * The last part of the ChatGPT account's limits is kept for Victor's organization (#20615): once the account has used
 * this much of its 5-hour or weekly limit, agents' own tests (`dev/...`) are refused until that limit resets. CI jobs
 * hold up pull requests, so they go on to a higher 5-hour line. Other callers have no 5-hour line, only the weekly one below.
 */
export const DEV_HOLD_AT_PERCENT = 70;
export const CI_HOLD_AT_PERCENT = 95;
/**
 * Victor keeps 7 of every 10 units of this account's week (Dec 24): every caller but his own organization stops once this
 * much of the week is used, whoever used it, production labels and unlabelled calls included.
 */
export const TEST_HOLD_AT_WEEKLY_PERCENT = 30;

/** The labels only the workflows send: the same prefixes as the relay's two standing CI entries. */
const CI_CALLER_PREFIXES = ["dev/ci-", "dev/dozaldevs-app@vm"];

export function isCiCaller(caller: string): boolean {
  return CI_CALLER_PREFIXES.some((prefix) => caller.startsWith(prefix));
}

/** Victor's own organization, the only caller that goes past his weekly line. */
const VICTOR_ORG = "org:4b248aa1-88b8-4742-8ba1-fd670cc9561b";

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
function heldUntil(
  account: AccountUsage,
  now: number,
  fiveHourLine: number,
  weeklyLine: number,
): number | null {
  const resets = [
    [account.fiveHourUsedPercent, account.fiveHourResetsAt, fiveHourLine],
    [account.weeklyUsedPercent, account.weeklyResetsAt, weeklyLine],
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
  pastHold = false,
): { until: string; message: string; line: number } | null {
  if (caller?.includes(VICTOR_ORG) || accounts.length === 0) return null;
  const test = caller?.startsWith("dev/") ?? false;
  // A live past-hold go-ahead lets its agent go as far as CI does, never further.
  const ci = test && (pastHold || isCiCaller(caller!));
  const line = !test ? Infinity : ci ? CI_HOLD_AT_PERCENT : DEV_HOLD_AT_PERCENT;
  const resets: number[] = [];
  let weekly = true;
  for (const account of accounts) {
    const reset = heldUntil(account, now, line, TEST_HOLD_AT_WEEKLY_PERCENT);
    if (reset === null) return null;
    resets.push(reset);
    weekly &&= (account.weeklyUsedPercent ?? 0) >= TEST_HOLD_AT_WEEKLY_PERCENT;
  }
  const until = new Date(Math.min(...resets)).toISOString();
  const when = `${until.slice(0, 10)} ${until.slice(11, 16)} UTC`;
  if (weekly)
    return {
      until,
      line: TEST_HOLD_AT_WEEKLY_PERCENT,
      message: `The rest of this ChatGPT week is Victor's own: every other use stops at ${TEST_HOLD_AT_WEEKLY_PERCENT}% used. The week refills ${when}.`,
    };
  const full = `The test account is full until ${when}.`;
  return {
    until,
    line,
    message: ci
      ? full
      : `${full} What is left is kept for CI and production: stop here and try again after that.`,
  };
}
