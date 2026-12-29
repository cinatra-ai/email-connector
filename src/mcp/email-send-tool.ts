// The `email_send` tool's input schema, its outward declaration and the one
// check of the values a send needs. Both registration paths (the host-static
// module in ./module.ts and `register(ctx)` in ../register.ts) use these, so
// the two cannot drift.

import { z } from "zod";

import { EmailNotSentError } from "../not-sent";

/**
 * The tool's input. The recipient, subject and body are OPTIONAL in the
 * schema on purpose: during an agent run the call names only the approved item
 * (`artifactId`, `representationRevisionId`), the host checks the call against
 * this schema before it fills the bound values, and a schema that required them
 * would refuse that call. `requireEmailSendMessage` refuses a call that still
 * lacks one of them when the handler runs, whoever calls.
 */
export const emailSendInputSchema = z.object({
  artifactId: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Agent runs only: the approved email item. The host fills to, subject and textBody from what the person approved.",
    ),
  representationRevisionId: z
    .string()
    .min(1)
    .optional()
    .describe("Agent runs only: the approved revision of that item."),
  to: z
    .union([z.string().min(1), z.array(z.string().min(1)).min(1)])
    .optional()
    .describe("The recipient address, or a list of addresses. Needed for every send."),
  subject: z.string().min(1).optional().describe("The subject line. Needed for every send."),
  textBody: z.string().min(1).optional().describe("The plain-text body. Needed for every send."),
  cc: z.array(z.string().min(1)).optional(),
  bcc: z.array(z.string().min(1)).optional(),
  replyTo: z.string().optional(),
  fromName: z.string().optional(),
  fromEmail: z
    .string()
    .optional()
    .describe(
      "Optional. The address to send from: the acting person's mailbox or one they may send as. " +
        "Without it, the person's default mailbox sends. A sender that cannot send from it refuses the call; " +
        "nothing is sent from another address. On an agent run the host fills it from the publish card's From row.",
    ),
  providerThreadId: z
    .string()
    .optional()
    .describe("Optional. To answer inside a conversation: the id of that conversation at the mailbox."),
  inReplyTo: z
    .string()
    .optional()
    .describe("Optional. To answer inside a conversation: the Message-ID of the email that is answered."),
  references: z
    .array(z.string())
    .optional()
    .describe("Optional. To answer inside a conversation: the Message-IDs of the earlier emails."),
  belongsTo: z
    .string()
    .optional()
    .describe(
      "Optional. The id of what this email is sent for. It is kept on the record of the sent email only: it " +
        "changes neither the email nor who gets it. On an agent run the host fills it.",
    ),
  // Routing overrides. Defined precedence is not mutually-exclusive-enforced
  // because precedence is a friendlier API than a hard reject: the facade's
  // resolveConnectorId checks `explicitConnectorId` FIRST, so if BOTH are
  // passed `connectorId` wins and `senderIdentityId` is ignored. Callers
  // should pass at most one; passing both is not an error, just redundant.
  connectorId: z.string().optional(),
  senderIdentityId: z.string().optional(),
});

export type EmailSendInput = z.infer<typeof emailSendInputSchema>;

// cinatra#3745 and cinatra#4860: `email_send` sends a message on a person's
// behalf, so its registration declares `outward`: during an agent run the host
// holds each call for the person's released publish decision.
//   - `subject` names the two arguments that carry the approved item and its
//     revision.
//   - `bind` asks the host to fill the rest on an agent run: `to` and `subject`
//     from the `email` and `subject` columns of the publish card's list row over
//     the input `recipients`, and `textBody` from the text of the item's
//     pinned revision, and `fromEmail` from the card's text row over the
//     input `senderEmail` (the From the person approved). The run's call then
//     names only the item; the host refuses any other argument.
//     `belongsTo` is a reference the card does not show: the host fills it from
//     the step input `belongsTo` where the step has one (cinatra#6809). It may
//     go to the sent-email record only, never into the email or its routing.
//   - The record is the one at the item's position, and its `artifactId`
//     field (the `key`) must hold the item's artifact id, or the host refuses
//     the call: each record of `recipients` carries the `artifactId` of its
//     mail body, so a list in another order than the items never sends one
//     person's text to another.
// A publishing step whose card shows these rows under other names cannot drive
// this tool on an agent run: the host refuses the call. A chat call (no agent
// run) is not filled and keeps its own arguments. A declaration only adds a
// hold; it never authorizes a call. Kept in one constant so an SDK config type
// that does not list `bind` yet still accepts the registration. The host-static
// module spreads it; `register(ctx)` names `outward: EMAIL_SEND_OUTWARD.outward`,
// because the host's authz inventory refuses a spread in that registration.
export const EMAIL_SEND_OUTWARD = {
  outward: {
    subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" },
    bind: {
      fromRow: {
        to: { input: "recipients", field: "email", key: "artifactId" },
        subject: { input: "recipients", field: "subject", key: "artifactId" },
        fromEmail: { input: "senderEmail" },
      },
      revisionText: "textBody",
      belongsTo: { input: "belongsTo" },
    },
  },
};

const filled = (v: unknown): v is string => typeof v === "string" && v.trim().length > 0;

/**
 * The fields of a call that place the email inside a conversation. A blank text,
 * an empty list and a blank entry of a list count as not given; a field that is
 * not given has no key at all.
 */
export function emailSendConversation(input: EmailSendInput): {
  providerThreadId?: string;
  inReplyTo?: string;
  references?: string[];
} {
  const references = (input.references ?? []).filter(filled);
  return {
    ...(filled(input.providerThreadId) ? { providerThreadId: input.providerThreadId } : {}),
    ...(filled(input.inReplyTo) ? { inReplyTo: input.inReplyTo } : {}),
    ...(references.length > 0 ? { references } : {}),
  };
}

/**
 * The facade's routing options for a call. A call that names a sender
 * (`fromEmail`) also asks the facade to refuse when the resolved sender
 * cannot honour it: an approved From is sent or refused, never replaced by
 * another mailbox. A call without one gets exactly the options it had before.
 * What the email belongs to is handed on for the sent-email record, whose field
 * for it is `campaignId`; a blank reference counts as not given.
 */
export function emailSendRouting(
  input: EmailSendInput,
  actor: { userId?: string; orgId?: string },
): {
  connectorId?: string;
  senderIdentityId?: string;
  userId?: string;
  orgId?: string;
  requireFromHonoured?: true;
  requireConversationHonoured?: true;
  correlation?: { campaignId: string };
} {
  return {
    connectorId: input.connectorId,
    senderIdentityId: input.senderIdentityId,
    userId: actor.userId,
    orgId: actor.orgId,
    ...(filled(input.fromEmail) ? { requireFromHonoured: true as const } : {}),
    ...(Object.keys(emailSendConversation(input)).length > 0
      ? { requireConversationHonoured: true as const }
      : {}),
    ...(filled(input.belongsTo) ? { correlation: { campaignId: input.belongsTo } } : {}),
  };
}

/**
 * The recipient list, subject and body of a call, or an Error that names every
 * missing value. A blank value is missing. Nothing is sent when it throws.
 */
export function requireEmailSendMessage(input: EmailSendInput): {
  to: string[];
  subject: string;
  textBody: string;
} {
  const to = input.to === undefined ? [] : typeof input.to === "string" ? [input.to] : input.to;
  const missing: string[] = [];
  if (to.length === 0 || !to.every(filled)) missing.push("to");
  if (!filled(input.subject)) missing.push("subject");
  if (!filled(input.textBody)) missing.push("textBody");
  if (missing.length > 0) {
    throw new EmailNotSentError(`email_send: no email was sent: the call has no ${missing.join(", ")}.`);
  }
  return { to, subject: input.subject as string, textBody: input.textBody as string };
}
