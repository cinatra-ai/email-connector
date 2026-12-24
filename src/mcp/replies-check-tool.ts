// The `email_replies_check` read tool (cinatra#6836): has a recipient answered
// since a given time? One call takes up to 50 entries and gives each one of
// three answers: answered (with the time), not answered, cannot tell (with a
// reason). A step of an agent's own flow calls it without a model
// (`passthroughStep: "read"`).
//
// Any mail from the recipient since the time counts as an answer, an automatic
// reply included. What an answer means is decided by the agent that asks.
//
// "Not answered" is only said when the right mailbox was read: the mailbox of
// the acting person that sends from the entry's sending address. A failed read,
// a provider that is not a person's mailbox (`connectionScope` other than
// "user", see the SDK's EmailConnectorDefinition) and an unknown sending
// address all give "cannot tell". The person comes from the trusted request
// context, never from the input, and no text of a mail is returned.

import { z } from "zod";
import type { EmailConnector } from "../contract";
import { findReplyThroughSystem } from "../facade";

export const EMAIL_REPLIES_CHECK_TOOL_NAME = "email_replies_check";
export const EMAIL_REPLIES_CHECK_MAX_ENTRIES = 50;

/** Entries looked up at the same time, so one call does not flood a mailbox. */
const PARALLEL_LOOKUPS = 5;

// One plain address. Characters that structure an address list or a mailbox
// search are refused: the address becomes part of the provider's search.
const PLAIN_ADDRESS = /^[^\s@<>(),:;"\\[\]{}]+@[^\s@<>(),:;"\\[\]{}]+$/;

const address = (field: string, whose: string) =>
  z
    .string({ error: `${field} is missing: give ${whose}.` })
    .trim()
    .regex(PLAIN_ADDRESS, { error: `${field} is not one plain email address: give ${whose}.` });

const SENT_AFTER_ERROR =
  "sentAfter is missing or cannot be read: give an ISO 8601 date and time with its zone, for example 2026-01-31T09:00:00Z.";

/** Strict: an input that names a person or another field is refused. */
export const emailRepliesCheckInputSchema = z
  .object({
    entries: z
      .array(
        z
          .object({
            recipientEmail: address("recipientEmail", "the address of the person who may have answered"),
            senderEmail: address("senderEmail", "the address the mail was sent from"),
            sentAfter: z.iso
              .datetime({ offset: true, error: SENT_AFTER_ERROR })
              .describe("The time since which to look: ISO 8601 with its zone."),
            providerThreadId: z
              .string()
              .optional()
              .describe("The conversation id the send returned, when known."),
          })
          .strict(),
        { error: "entries is missing: give a list of recipients to look for." },
      )
      .max(EMAIL_REPLIES_CHECK_MAX_ENTRIES, {
        error: `entries has more than ${EMAIL_REPLIES_CHECK_MAX_ENTRIES} entries: ask for at most ${EMAIL_REPLIES_CHECK_MAX_ENTRIES} in one call.`,
      }),
  })
  .strict();

export type EmailRepliesCheckEntry = z.infer<typeof emailRepliesCheckInputSchema>["entries"][number];

export const EMAIL_REPLIES_CHECK_TOOL_DESCRIPTION =
  "Tell for up to 50 recipients whether each has answered since a given time. Read-only: it " +
  "looks in the mailbox of the acting person that sends from `senderEmail`, and the person " +
  "comes from the request context. Any mail from the recipient since `sentAfter` counts as an " +
  "answer, automatic replies included. Returns { items, total } in the order of the entries; " +
  "each item has `recipientEmail`, `senderEmail` and `answer`: \"answered\" with `answeredAt`, " +
  "\"not_answered\", or \"cannot_tell\" with a `reason` when the mailbox could not be read or " +
  "the provider cannot read mail. No text of any mail is returned.";

export type EmailRepliesCheckItem = { recipientEmail: string; senderEmail: string } & (
  | { answer: "answered"; answeredAt: string }
  | { answer: "not_answered" }
  | { answer: "cannot_tell"; reason: string }
);
export type EmailRepliesCheckResult = { items: EmailRepliesCheckItem[]; total: number };

/** The entries of a call, or an Error that says in words what to correct. */
export function requireEmailRepliesCheckEntries(rawInput: unknown): EmailRepliesCheckEntry[] {
  const parsed = emailRepliesCheckInputSchema.safeParse(rawInput);
  if (parsed.success) return parsed.data.entries;
  const problems = parsed.error.issues.map((issue) => {
    const index = issue.path[1];
    return typeof index === "number" ? `entry ${index + 1}: ${issue.message}` : issue.message;
  });
  throw new Error(`${EMAIL_REPLIES_CHECK_TOOL_NAME}: nothing was looked up. ${problems.join(" ")}`);
}

/** A person's mailbox and the addresses it sends from; `null` when they could not be read. */
type Mailbox = { connectorId: string; name: string; addresses: Set<string> | null };

const unreadable = (name: string) =>
  `The ${name} mailbox could not be read. Check that it is connected, then try again.`;

function warn(name: string, err: unknown): void {
  console.warn(
    `[email-connector] ${EMAIL_REPLIES_CHECK_TOOL_NAME}: reading ${name} failed: ${err instanceof Error ? err.message : String(err)}`,
  );
}

async function readMailbox(provider: EmailConnector, userId: string): Promise<Mailbox> {
  const { connectorId, name } = provider.definition;
  try {
    const status = await provider.getStatus({ userId });
    const aliases = (await provider.listFromAddresses?.({ userId })) ?? [];
    const addresses = [status.accountEmail, ...aliases.map((alias) => alias.email)]
      .filter((email): email is string => typeof email === "string" && email.trim().length > 0)
      .map((email) => email.trim().toLowerCase());
    return { connectorId, name, addresses: new Set(addresses) };
  } catch (err) {
    warn(name, err);
    return { connectorId, name, addresses: null };
  }
}

/** The answer for one entry, read through the facade from the mailbox that sends from its address. */
async function checkEntry(
  entry: EmailRepliesCheckEntry,
  mailboxes: readonly Mailbox[],
  noMailboxReason: string,
  actor: { userId: string; orgId?: string },
): Promise<EmailRepliesCheckItem> {
  const { recipientEmail, senderEmail, sentAfter } = entry;
  const cannotTell = (reason: string): EmailRepliesCheckItem => ({
    recipientEmail,
    senderEmail,
    answer: "cannot_tell",
    reason,
  });
  if (mailboxes.length === 0) return cannotTell(noMailboxReason);

  const owners = mailboxes.filter((mailbox) => mailbox.addresses?.has(senderEmail.toLowerCase()));
  if (owners.length === 0) {
    const failed = mailboxes.find((mailbox) => mailbox.addresses === null);
    return cannotTell(
      failed
        ? unreadable(failed.name)
        : `No connected mailbox of this person is known to send from ${senderEmail}. ` +
            `Connect that mailbox, or refresh its sending addresses.`,
    );
  }

  let failedReason: string | undefined;
  for (const { connectorId, name } of owners) {
    try {
      const match = await findReplyThroughSystem({
        connectorId,
        recipientEmail,
        sentAfter,
        providerThreadId: entry.providerThreadId?.trim() || undefined,
        userId: actor.userId,
        orgId: actor.orgId,
      });
      if (match) {
        const answeredAt = new Date(match.receivedAt).toISOString();
        return { recipientEmail, senderEmail, answer: "answered", answeredAt };
      }
    } catch (err) {
      warn(name, err);
      failedReason = unreadable(name);
    }
  }
  return failedReason ? cannotTell(failedReason) : { recipientEmail, senderEmail, answer: "not_answered" };
}

/** One answer for each entry, in the order of the entries. */
export async function checkEmailReplies(
  providers: readonly EmailConnector[],
  entries: readonly EmailRepliesCheckEntry[],
  actor: { userId: string; orgId?: string },
): Promise<EmailRepliesCheckResult> {
  const personal = providers.filter((provider) => provider.definition.connectionScope === "user");
  const mailboxes = await Promise.all(personal.map((provider) => readMailbox(provider, actor.userId)));
  const noMailboxReason =
    providers.length === 0
      ? "No email provider is installed."
      : `${providers.map((provider) => provider.definition.name).join(", ")} cannot read a person's mail.`;

  const items: EmailRepliesCheckItem[] = [];
  for (let at = 0; at < entries.length; at += PARALLEL_LOOKUPS) {
    const batch = entries.slice(at, at + PARALLEL_LOOKUPS);
    items.push(...(await Promise.all(batch.map((entry) => checkEntry(entry, mailboxes, noMailboxReason, actor)))));
  }
  return { items, total: items.length };
}
