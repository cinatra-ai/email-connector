// How `email_send` says that no email was sent (cinatra#7117).
//
// A caller that has to know whether an email went out can rely on a tool error
// only: a thrown error can also be a lost connection after the provider took the
// email. So only failures that prove that nothing was sent are answered as a tool
// error: the connector's own refusals and a client status from the provider. Every
// other error is thrown on, unchanged, also a provider's refusal without a status.

/** The connector itself refused the call before a provider was asked. */
export class EmailNotSentError extends Error {}

/** A tool error in words only: an answer with data would count as a result. */
export type EmailNotSentAnswer = { isError: true; content: { type: "text"; text: string }[] };

/** Status codes that do not prove a refusal: the provider gave up waiting (408,
 *  499), or another call with the same content is under way or done (409). */
const UNPROVEN = new Set([408, 409, 499]);

const SENTENCES: Record<number, string> = {
  401: "No email was sent: the mail provider did not accept the sign-in. Connect the mailbox again.",
  403: "No email was sent: the mail provider does not allow this sender to send it.",
  413: "No email was sent: the email is too large for the mail provider.",
  429: "No email was sent: the mail provider takes no more emails from this sender for now. Try again later.",
};
const REFUSED = "No email was sent: the mail provider refused the email.";

/** The note of ONE send: did its provider call fail? Only then is the status of
 *  the send's error the provider's; an error from another step can carry one too. */
export type ProviderCall = { failed: boolean };

/** Runs the provider call of a send. Its error is noted and thrown on unchanged. */
export async function askProvider<T>(note: ProviderCall, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    note.failed = true;
    throw error;
  }
}

/** The words for an error that proves that nothing was sent, else null. The
 *  provider's own words are not used: they can hold an address or an id. */
function notSentWords(error: unknown, providerCall: ProviderCall): string | null {
  let status: unknown;
  try {
    if (error instanceof EmailNotSentError) return error.message;
    if (!(error instanceof Error) || !providerCall.failed) return null;
    ({ status } = error as { status?: unknown });
  } catch {
    // An error that cannot be read proves nothing: the caller gets it as it is.
    return null;
  }
  if (typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 499) return null;
  return UNPROVEN.has(status) ? null : (SENTENCES[status] ?? REFUSED);
}

/** Runs a send. A failure that proves that nothing was sent is the answer. */
export async function answerNotSent<T>(
  send: (providerCall: ProviderCall) => Promise<T>,
): Promise<T | EmailNotSentAnswer> {
  const providerCall: ProviderCall = { failed: false };
  try {
    return await send(providerCall);
  } catch (error) {
    const text = notSentWords(error, providerCall);
    if (text === null) throw error;
    return { isError: true, content: [{ type: "text", text }] };
  }
}
