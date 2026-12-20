import "server-only";

// ---------------------------------------------------------------------------
// @cinatra-ai/email-connector MCP module — exposes the `email_send`
// primitive and the `email_sender_addresses_list` read (cinatra#6461). Wired
// into the Cinatra MCP server registry from `src/lib/mcp-server.ts` alongside
// the other createXModule() helpers.
//
// Current email outreach sends flow through
// `email_outreach_send_initial_start` (orchestrated, batch). `email_send` is
// the one-shot transactional primitive for chat and ad-hoc agents that just
// want to send a single email.
// ---------------------------------------------------------------------------

import { sendEmailThroughSystem } from "../facade";
import { EMAIL_SEND_OUTWARD, emailSendInputSchema, emailSendRouting, requireEmailSendMessage } from "./email-send-tool";
import { listInstalledEmailConnectors } from "../registry";
import {
  EMAIL_SENDER_ADDRESSES_TOOL_DESCRIPTION,
  EMAIL_SENDER_ADDRESSES_TOOL_NAME,
  emailSenderAddressesInputSchema,
  listEmailSenderAddresses,
} from "./sender-addresses-tool";

// cinatra#6461: the sender-address read is a tool a flow step calls without a
// model (`passthroughStep: "read"`) and that acts on nothing outside
// (`outward: "none"`). Spread from constants, like the other connectors'
// declarations: the SDK config type does not list `passthroughStep`, and a
// host that does not read a field ignores it.
const READ_STEP = { passthroughStep: "read" as const };
const NO_OUTWARD = { outward: "none" as const };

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
        "Send a single transactional email via the user's primary email connector " +
        "(or an explicit connectorId / senderIdentityId override). Provider-agnostic " +
        "wrapper around the @cinatra-ai/email-connector facade — works with Gmail today " +
        "and any future provider (SMTP, SES, Outlook) the operator registers.",
      inputSchema: emailSendInputSchema,
      ...EMAIL_SEND_OUTWARD,
    },
    async (rawInput) => {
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
        },
        emailSendRouting(input, { userId, orgId }),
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
    },
  );

  // cinatra#6461: the addresses the acting person may send from, for a step of
  // an agent's own flow. The person comes from the host-injected resolver, the
  // providers from the registry (the live `email-send` providers included).
  server.registerTool(
    "email_sender_addresses_list",
    {
      title: EMAIL_SENDER_ADDRESSES_TOOL_NAME,
      description: EMAIL_SENDER_ADDRESSES_TOOL_DESCRIPTION,
      inputSchema: emailSenderAddressesInputSchema,
      ...NO_OUTWARD,
      ...READ_STEP,
    },
    async () => {
      const actor = resolveActor ? await resolveActor() : {};
      const userId =
        typeof actor?.userId === "string" && actor.userId.trim().length > 0 ? actor.userId : undefined;
      if (!userId) {
        throw new Error(
          "email_sender_addresses_list: the request carries no acting person, so no address is listed.",
        );
      }
      const result = await listEmailSenderAddresses(listInstalledEmailConnectors(), userId);
      return {
        content: [{ type: "text", text: JSON.stringify(result) }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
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
