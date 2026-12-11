/**
 * Test traffic must carry masked customer data (the app's D-2055 rule): only @example.com emails and
 * 555 phone numbers. A test run names its go-ahead in the caller label (`/go:<name>`); an agent's own
 * work carries no `/go:` and legitimately reads real customer data, so only go-ahead traffic is checked.
 * Mechanics only, the same fixed formats as the app's `src/lib/test-set-privacy.ts`.
 * A refusal names the kinds and counts it found, never a value.
 */

const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/g;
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
  return `test request refused: it holds ${kinds.join(" and ")} that look real. Test traffic must be masked first: @example.com emails and 555 phone numbers (the app's test-set privacy check).`;
}
