/**
 * The last part of the ChatGPT account's limits is kept for Victor's organization (#20615): once the account has used
 * this much of its 5-hour or weekly limit, agents' own tests (`dev/...`) are refused until that limit resets. CI jobs
 * hold up pull requests, so they go on to a higher line. Other callers are held only by the weekly line below.
 */
export const DEV_HOLD_AT_PERCENT = 70;
export const CI_HOLD_AT_PERCENT = 95;
/**
 * Victor keeps 7 of every 10 units of this account's week (Dec 24): agents' tests and CI jobs alike stop once this much of
 * the week is used, whoever used it. Every other caller stops there too, production labels and unlabelled calls included.
 */
export const TEST_HOLD_AT_WEEKLY_PERCENT = 30;
/**
 * For one week only (Victor, Dec 30): releases' own tests would have stopped at 30%, so the line is higher until that
 * week refills (Tue Jan 5, 7:41 PM CT), and is 30% again from then on with nothing to do.
 */
export const RAISED_WEEKLY_PERCENT = 65;
export const RAISED_WEEKLY_UNTIL = Date.parse("2027-01-06T01:41:00Z");

export function weeklyShareLine(now: number): number {
  return now < RAISED_WEEKLY_UNTIL
    ? RAISED_WEEKLY_PERCENT
    : TEST_HOLD_AT_WEEKLY_PERCENT;
}
/**
 * The browser hiring test may use the whole week (Victor, Dec 24). It is known by its CI job's label sent with the
 * key only GitHub's checks hold: a label alone is something any holder of a relay key can type.
 */
export const CI_KEY_NAME = "ci-actions";
const HIRE_TEST = /^dev\/ci-hire-in-browser@(\d+)[:/]/;

/** The hiring test's run number in a caller label, or null when the label is not a hiring test's. */
export function hireTestRun(caller: string | undefined): string | null {
  return HIRE_TEST.exec(caller ?? "")?.[1] ?? null;
}

/** Victor's own organization, the only caller that goes past his weekly line. */
const VICTOR_ORG = "org:4b248aa1-88b8-4742-8ba1-fd670cc9561b";

/** The labels only the workflows send: the same prefixes as the relay's two standing CI entries. */
const CI_CALLER_PREFIXES = ["dev/ci-", "dev/dozaldevs-app@vm"];

export function isCiCaller(caller: string): boolean {
  return CI_CALLER_PREFIXES.some((prefix) => caller.startsWith(prefix));
}

/** "Sat, Dec 26, 3:51 PM CT": the time the way Victor reads it. */
function centralTime(iso: string): string {
  const time = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  }).format(new Date(iso));
  return `${time} CT`;
}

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
  keyName = "",
): { until: string; message: string; line: number } | null {
  if (caller?.split("/").includes(VICTOR_ORG) || accounts.length === 0)
    return null;
  const test = caller?.startsWith("dev/") ?? false;
  const hireTest = keyName === CI_KEY_NAME && HIRE_TEST.test(caller ?? "");
  const share = weeklyShareLine(now);
  const weeklyLine = hireTest ? 100 : share;
  // A live past-hold go-ahead lets its agent go as far as CI does, never further.
  const ci = test && (pastHold || isCiCaller(caller!));
  // Everyone else has no 5-hour line, only the weekly one.
  const line = !test ? Infinity : ci ? CI_HOLD_AT_PERCENT : DEV_HOLD_AT_PERCENT;
  const resets: number[] = [];
  let weekly = true;
  for (const account of accounts) {
    // A week already used up is left to the upstream's own 429 for anyone but a test. Between the line and a full week
    // they get a 429 from here (server.ts), so our app moves to its backup as it does on a full account.
    if (!test && (account.weeklyUsedPercent ?? 0) >= 100) continue;
    const reset = heldUntil(account, now, line, weeklyLine);
    if (reset === null) return null;
    resets.push(reset);
    weekly &&= (account.weeklyUsedPercent ?? 0) >= weeklyLine;
  }
  if (!resets.length) return null;
  const until = new Date(Math.min(...resets)).toISOString();
  if (weekly && weeklyLine === share)
    return {
      until,
      line: share,
      message: `The rest of this ChatGPT week is Victor's own: every other use stops at ${share}% used. The test account's week refills ${centralTime(until)}.`,
    };
  const full = `The test account is full until ${until.slice(0, 10)} ${until.slice(11, 16)} UTC.`;
  return {
    until,
    line,
    message: ci
      ? full
      : `${full} What is left is kept for CI and production: stop here and try again after that.`,
  };
}
