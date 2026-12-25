// The email-connector's `register(ctx)` server entry.
//
// Transport-registration cutover: this facade CONFIGURES ITSELF at activation — the host no longer
// imports this package to call `configureEmailSystem`:
//   - the dev-mode override and the sent-email writer are resolved from the
//     `@cinatra-ai/host:email-routing` capability the host publishes at boot;
//   - who may use a provider is the host's answer
//     (`@cinatra-ai/host:connector-access`), asked on every call;
//   - the providers are the live `email-send` capability providers, read via
//     the captured ctx on every call.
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
import type { EmailSystemMessage } from "./contract";
import { emailProviderEntries, readPersonsProviders } from "./providers";
import { EMAIL_SEND_OUTWARD, EMAIL_SEND_TOOL_DESCRIPTION, emailSendInputSchema, emailSendRouting, requireEmailSendMessage } from "./mcp/email-send-tool";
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
  const listProviders = () => emailProviderEntries(ctx.capabilities.resolveProviders("email-send"));
  const deps: EmailSystemDeps = {
    readProviders: (person, connectorId) =>
      readPersonsProviders(
        listProviders().filter(({ connector }) => !connectorId || connector.definition.connectorId === connectorId),
        person,
        ctx.capabilities.resolveProviders("@cinatra-ai/host:connector-access")[0]?.impl,
      ),
    applyDevModeOverride: (msg) => routing.applyDevModeOverride<EmailSystemMessage>(msg),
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
      return listEmailSenderAddresses(listProviders().map(({ connector }) => connector), userId);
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
      const providers = await deps.readProviders({ userId, orgId: nonEmpty(actor?.organizationId) });
      return checkEmailReplies(providers, entries, userId);
    },
  });

  ctx.mcp.registerTool({
    name: "email_send",
    description: EMAIL_SEND_TOOL_DESCRIPTION,
    inputSchema: emailSendInputSchema,
    // Written as a named property, not a spread: the host's authz inventory
    // reads a registration's object literal and refuses a spread in it.
    outward: EMAIL_SEND_OUTWARD.outward,
    handler: async (rawInput) => {
      const input = emailSendInputSchema.parse(rawInput);
      // Refuse a call that lacks a recipient, subject or body before anything
      // else runs, whoever calls (cinatra#4860).
      const message = requireEmailSendMessage(input);
      // Resolve the actor from the TRUSTED request/run context (never from
      // input). Blank ids are absent: a call without a person sends nothing.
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
        },
        emailSendRouting(input, { userId, orgId }),
      );
    },
  });
}
