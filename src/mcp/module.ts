import "server-only";

// ---------------------------------------------------------------------------
// @cinatra-ai/email-connector MCP module — exposes the `email_send`
// primitive. Wired into the Cinatra MCP server registry from
// `src/lib/mcp-server.ts` alongside the other createXModule() helpers. The
// `email_sender_addresses_list` read is registered by `register(ctx)` only
// (../register.ts, cinatra#6461).
//
// Current email outreach sends flow through
// `email_outreach_send_initial_start` (orchestrated, batch). `email_send` is
// the one-shot transactional primitive for chat and ad-hoc agents that just
// want to send a single email.
// ---------------------------------------------------------------------------

import { sendEmailThroughSystem } from "../facade";
import { answerNotSent } from "../not-sent";
import { EMAIL_SEND_OUTWARD, emailSendConversation, emailSendInputSchema, emailSendRouting, requireEmailSendMessage } from "./email-send-tool";
// Structural tool-server type — the narrow `registerTool` surface this module
// uses. Kept STRUCTURAL (not imported from `@cinatra-ai/mcp-server`) so the
// connector depends only on the SDK; the host's real `McpRuntimeToolServer`,
// which `src/lib/mcp-server.ts` passes to `createEmailModule`, satisfies it.
// The canonical IoC registration path is `register(ctx)` (see ../register.ts);
// this host-static module remains the production-serving path until the host→connector cutover
// retires it (the registrations dedupe by tool name).
type EmailToolServer = {
  // Permissive on purpose: the host's real `McpRuntimeToolServer.registerTool`
  // is an overloaded signature, so the structural type must be a supertype it
  // satisfies. The single call site below passes (name, config, handler).
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  registerTool(...args: any[]): unknown;
};

/**
 * Resolves the TRUSTED human subject `{ userId, orgId }` for the current
 * invocation. The host injects this (it reads the request/run context store);
 * the connector must NOT read the MCP SDK `extra` arg, which the host transport
 * does not populate with an actor.
 */
export type EmailSendActorResolver = () => Promise<{ userId?: string; orgId?: string }>;

export function registerEmailPrimitives(server: EmailToolServer, resolveActor?: EmailSendActorResolver): void {
  server.registerTool(
    "email_send",
    {
      title: "email_send",
      description:
        "Send a single transactional email via the only mailbox offering the sender address, else the default " +
        "(or an explicit connectorId / senderIdentityId override). Provider-agnostic " +
        "wrapper around the @cinatra-ai/email-connector facade — works with Gmail today " +
        "and any future provider (SMTP, SES, Outlook) the operator registers.",
      inputSchema: emailSendInputSchema,
      ...EMAIL_SEND_OUTWARD,
    },
    // A failure that proves that nothing was sent is answered as a tool error.
    (rawInput) => answerNotSent(async (providerCall) => {
      const input = emailSendInputSchema.parse(rawInput);
      // Refuse a call that lacks a recipient, subject or body before anything
      // else runs, whoever calls (cinatra#4860).
      const message = requireEmailSendMessage(input);
      // Resolve the trusted actor from the request/run context via the
      // host-injected resolver (NOT the MCP SDK `extra`, which carries no actor).
      const actor = resolveActor ? await resolveActor() : {};
      // Treat ""/whitespace as absent so a blank userId/orgId doesn't run a
      // doomed sender-identity lookup with ownerId="".
      const nonEmpty = (v: unknown): string | undefined =>
        typeof v === "string" && v.trim().length > 0 ? v : undefined;
      const userId = nonEmpty(actor?.userId);
      const orgId = nonEmpty(actor?.orgId);

      const receipt = await sendEmailThroughSystem(
        {
          to: message.to,
          subject: message.subject,
          textBody: message.textBody,
          cc: input.cc,
          bcc: input.bcc,
          replyTo: input.replyTo,
          fromName: input.fromName,
          fromEmail: input.fromEmail,
          ...emailSendConversation(input),
        },
        emailSendRouting(input, { userId, orgId }),
        providerCall,
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(receipt),
          },
        ],
        structuredContent: receipt as unknown as Record<string, unknown>,
      };
    }),
  );

}

/**
 * Factory matching the createXModule() naming used by the other connector
 * modules (createGmailModule, createWordPressModule, etc.). The host imports
 * this from `@cinatra-ai/email-connector/mcp-module` and wires it in
 * `src/lib/mcp-server.ts`.
 */
export function createEmailModule(deps?: { resolveActor?: EmailSendActorResolver }) {
  return {
    registerCapabilities: (server: EmailToolServer) => registerEmailPrimitives(server, deps?.resolveActor),
  };
}
