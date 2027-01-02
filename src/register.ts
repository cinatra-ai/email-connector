// The email-connector's `register(ctx)` server entry.
//
// Transport-registration cutover: this facade CONFIGURES ITSELF at activation — the host no longer
// imports this package to call `configureEmailSystem`:
//   - the host-side routing impls (sender-identity resolution, dev-mode
//     override, sent-email writer) are resolved from the
//     `@cinatra-ai/host:email-routing` capability the host publishes at boot;
//   - the provider source merges the registry with the live `email-send`
//     capability providers via the captured ctx (lazy on every read);
//   - the routing chain's final fallback (the first provider the person may use) lives in
//     the facade itself.
//
// It also registers the `email_send` MCP primitive through the host `ctx`
// ports: `ctx.mcp.registerTool` registers the tool, `ctx.authSession` resolves
// the trusted actor, and delivery flows through the provider-neutral facade.
// Beside it, the read tool `email_sender_addresses_list` (cinatra#6461) gives a
// step of an agent's own flow the addresses the person may send from, and
// `email_replies_check` (cinatra#6836) tells it who has answered since a time.
//
// SDK imports here are TYPE-ONLY (host-peer value-import gate): the host
// routing impls arrive as DATA through `ctx.capabilities`.

import "server-only";
import type {
  ExtensionHostContext,
  HostEmailRoutingService,
  HostMcpToolRegistration,
} from "@cinatra-ai/sdk-extensions";
import { configureEmailSystem, sendEmailThroughSystem, type EmailSystemDeps } from "./facade";
import type { EmailConnector, EmailSystemMessage } from "./contract";
import { answerNotSent } from "./not-sent";
import { usableConnectors } from "./usable-connectors";
import { EMAIL_SEND_OUTWARD, emailSendConversation, emailSendInputSchema, emailSendRouting, requireEmailSendMessage } from "./mcp/email-send-tool";
import {
  EMAIL_SENDER_ADDRESSES_TOOL_DESCRIPTION,
  emailSenderAddressesInputSchema,
  listEmailSenderAddresses,
} from "./mcp/sender-addresses-tool";
import {
  EMAIL_REPLIES_CHECK_TOOL_DESCRIPTION,
  checkEmailReplies,
  emailRepliesCheckInputSchema,
  requireEmailRepliesCheckEntries,
} from "./mcp/replies-check-tool";

// The host's tool registry reads a registration's `passthroughStep` (whether a
// flow step may call the tool without a model, cinatra#3745) on this road too;
// the SDK's registration type does not list the field yet. The context is typed
// with it so the read tool below states it as a named property: the host's authz
// inventory refuses a spread or a cast in a registration.
type StepDeclaringRegistration = HostMcpToolRegistration & { passthroughStep?: "read" | "publishing" };
type RegisterContext = Omit<ExtensionHostContext, "mcp"> & {
  mcp: Omit<ExtensionHostContext["mcp"], "registerTool"> & {
    registerTool(tool: StepDeclaringRegistration): void;
  };
};

const PACKAGE_NAME = "@cinatra-ai/email-connector";

// Structural guard: a capability impl is `unknown` by contract — validate the
// EmailConnector shape before the registry trusts it.
function isEmailConnector(impl: unknown): impl is EmailConnector {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as {
    definition?: { connectorId?: unknown; name?: unknown };
    send?: unknown;
    findReply?: unknown;
    getStatus?: unknown;
  };
  return (
    typeof candidate.definition?.connectorId === "string" &&
    typeof candidate.definition?.name === "string" &&
    typeof candidate.send === "function" &&
    // findReply is REQUIRED by the contract and called unconditionally by the
    // facade's reply lookup — a provider without it must never pass the guard.
    typeof candidate.findReply === "function" &&
    typeof candidate.getStatus === "function"
  );
}

function hostEmailRouting(ctx: Pick<ExtensionHostContext, "capabilities">): HostEmailRoutingService | null {
  const provider = ctx.capabilities.resolveProviders("@cinatra-ai/host:email-routing")[0];
  return (provider?.impl as HostEmailRoutingService | undefined) ?? null;
}

const nonEmpty = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim().length > 0 ? v : undefined;

export function register(ctx: RegisterContext): void {
  // Self-configure the facade. The host routing service is REQUIRED on a
  // cutover host (it is published by a boot import well before activation);
  // fail loud if absent so a mis-wired boot can't silently mis-route mail.
  const routing = hostEmailRouting(ctx);
  if (!routing) {
    throw new Error(
      `${PACKAGE_NAME}: host service "@cinatra-ai/host:email-routing" is not registered — ` +
        `the host boot wiring (register-email-providers) must run before activation.`,
    );
  }
  const deps: EmailSystemDeps = {
    resolveConnectorId: (opts) => routing.resolveConnectorId(opts),
    usableConnectors: (connectors, person) =>
      usableConnectors(ctx.capabilities, connectors, person, "No email was sent"),
    applyDevModeOverride: (msg) => routing.applyDevModeOverride<EmailSystemMessage>(msg),
    // Lazy capability-provider source: providers that registered behind the
    // `email-send` capability surface to both registry read paths.
    resolveConnectorProviders: () =>
      ctx.capabilities
        .resolveProviders("email-send")
        .map((p) => p.impl)
        .filter(isEmailConnector),
  };
  // The routing service's writer takes the msg/receipt as `unknown` (the host
  // service contract is shape-agnostic), so the facade's typed input is
  // directly assignable.
  const saveSentEmailObject = routing.saveSentEmailObject?.bind(routing);
  if (saveSentEmailObject) {
    deps.saveSentEmailObject = (input) => saveSentEmailObject(input);
  }
  configureEmailSystem(deps);

  // cinatra#6461: the addresses the acting person may send from, for a step of
  // an agent's own flow that calls it without a model. Registered here, on the
  // register(ctx) road, so the host classifies it as an extension tool by its
  // registration and core names no tool of this connector.
  ctx.mcp.registerTool({
    name: "email_sender_addresses_list",
    description: EMAIL_SENDER_ADDRESSES_TOOL_DESCRIPTION,
    inputSchema: emailSenderAddressesInputSchema,
    outward: "none",
    passthroughStep: "read",
    handler: async () => {
      const actor = await ctx.authSession.getActor();
      const userId = nonEmpty(actor?.userId);
      if (!userId) {
        throw new Error(
          "email_sender_addresses_list: the request carries no acting person, so no address is listed.",
        );
      }
      const { connectors, refusal } = await usableConnectors(
        ctx.capabilities,
        deps.resolveConnectorProviders?.() ?? [],
        { userId, orgId: nonEmpty(actor?.organizationId) },
        "No address is listed",
      );
      if (refusal) return { items: [], total: 0, reason: `No address is listed: ${refusal}` };
      return listEmailSenderAddresses(connectors, userId);
    },
  });

  // cinatra#6836: whether recipients have answered since a given time, for a
  // step of an agent's own flow. It reads the acting person's mailbox only and
  // decides nothing about what an answer means.
  ctx.mcp.registerTool({
    name: "email_replies_check",
    description: EMAIL_REPLIES_CHECK_TOOL_DESCRIPTION,
    inputSchema: emailRepliesCheckInputSchema,
    outward: "none",
    passthroughStep: "read",
    annotations: {
      title: "Check whether recipients have answered",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    handler: async (rawInput) => {
      const entries = requireEmailRepliesCheckEntries(rawInput);
      const actor = await ctx.authSession.getActor();
      const userId = nonEmpty(actor?.userId);
      if (!userId) {
        throw new Error(
          "email_replies_check: the request carries no acting person, so no mailbox is read.",
        );
      }
      const { connectors, refusal } = await usableConnectors(
        ctx.capabilities,
        deps.resolveConnectorProviders?.() ?? [],
        { userId, orgId: nonEmpty(actor?.organizationId) },
        "No mailbox was read",
      );
      return checkEmailReplies(connectors, entries, userId, refusal && `No mailbox was read: ${refusal}`);
    },
  });

  ctx.mcp.registerTool({
    name: "email_send",
    description:
      "Send a single transactional email via the only mailbox offering the sender address, else the default " +
      "(or an explicit connectorId / senderIdentityId override). Provider-agnostic " +
      "wrapper around the email-send capability — works with Gmail today and any " +
      "future provider (SMTP, SES, Outlook) the operator registers.",
    inputSchema: emailSendInputSchema,
    // Written as a named property, not a spread: the host's authz inventory
    // reads a registration's object literal and refuses a spread in it.
    outward: EMAIL_SEND_OUTWARD.outward,
    // A failure that proves that nothing was sent is answered as a tool error.
    handler: (rawInput) => answerNotSent(async (providerCall) => {
      const input = emailSendInputSchema.parse(rawInput);
      // Refuse a call that lacks a recipient, subject or body before anything
      // else runs, whoever calls (cinatra#4860).
      const message = requireEmailSendMessage(input);
      // Resolve the actor from the TRUSTED request/run context (never from
      // input). Treat blank ids as absent so a doomed sender-identity lookup
      // with ownerId="" is skipped.
      const actor = await ctx.authSession.getActor();
      const userId = nonEmpty(actor?.userId);
      const orgId = nonEmpty(actor?.organizationId);

      // The host wraps a plain handler result into the MCP envelope; return the
      // receipt directly.
      return sendEmailThroughSystem(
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
    }),
  });
}
