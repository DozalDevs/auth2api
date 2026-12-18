/**
 * Test traffic must carry masked customer data (the app's D-2055 rule): only @example.com emails and
 * 555 phone numbers. A test run names its go-ahead in the caller label (`/go:<name>`); an agent's own
 * work carries no `/go:` and legitimately reads real customer data, so only go-ahead traffic is checked.
 * Mechanics only, the same fixed formats as the app's `src/lib/test-set-privacy.ts`.
 * A refusal names the kinds and counts it found, never a value.
 */

// Bounded lengths keep the scan linear on long prompts. The domain must end in a letters-only top-level
// label: a package path such as `credential-provider-node@3.972.101_` is a version, not an address, and
// every test run's prompt carried six of them, so the relay refused every hire-chat check (D-7265).
const EMAIL = /[\w.+-]{1,64}@(?:[A-Za-z0-9-]{1,63}\.){1,8}[A-Za-z]{2,24}\b/g;
const PHONE = /\(?\b\d{3}\)?[ .-]?\d{3}[ .-]?\d{4}\b/g;
const MASKED_PHONE = /^\(?\d{3}\)?[ .-]?555[ .-]?\d{4}$/;

/** Real-looking contact details in `text`, by kind and count; empty when everything is masked. */
export function realContactKinds(text: string): string[] {
  const out: string[] = [];
  const emails = (text.match(EMAIL) ?? []).filter(
    (e) => !e.toLowerCase().endsWith("@example.com"),
  );
  if (emails.length)
    out.push(`${emails.length} email${emails.length === 1 ? "" : "s"}`);
  const phones = (text.match(PHONE) ?? []).filter((p) => !MASKED_PHONE.test(p));
  if (phones.length)
    out.push(`${phones.length} phone number${phones.length === 1 ? "" : "s"}`);
  return out;
}

/** The refusal message for a go-ahead request whose body holds real contact details, or null. */
export function testContactRefusal(
  goAgent: string | undefined,
  body: unknown,
): string | null {
  if (!goAgent || body == null) return null;
  const kinds = realContactKinds(JSON.stringify(body));
  if (!kinds.length) return null;
  return `test request refused: it holds ${kinds.join(" and ")} that look like real contact details. Replace real emails with @example.com ones and real phone numbers with 555 numbers, then send it again.`;
}
