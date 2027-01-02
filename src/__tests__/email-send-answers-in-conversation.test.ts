import { describe, it, expect, vi, beforeEach } from "vitest";

// `mcp/module.ts`, `register.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));

import { configureEmailSystem } from "../facade";
import { emailConnectorRegistry } from "../registry";
import { registerEmailPrimitives } from "../mcp/module";
import { register } from "../register";
import type { EmailConnector, EmailSystemMessage } from "../contract";
import { allUsable } from "./open-access";

// cinatra#7128: `email_send` answers inside a conversation. A mailbox receives
// the three fields; a sending service cannot, so the call is refused.

const FIELDS = {
  providerThreadId: "thread-1",
  inReplyTo: "<a@mail.example>",
  references: ["<z@mail.example>", "<a@mail.example>"],
};
const MAIL = { to: ["ada@example.com"], subject: "Re: hello", textBody: "body" };
const REFUSAL =
  "@cinatra-ai/email-connector: no email was sent: Fixedmail cannot answer inside a conversation. " +
  "Send from a mailbox, or leave out providerThreadId, inReplyTo and references.";

const sent = vi.fn((_message: EmailSystemMessage) => undefined);
const save = vi.fn(async () => undefined);

function provider(connectorId: string, name: string, mailbox: boolean): EmailConnector {
  return {
    definition: {
      connectorId,
      name,
      slug: connectorId,
      description: "",
      settingsHref: `/connectors/${connectorId}`,
      ...(mailbox ? { connectionScope: "user" as const } : {}),
    },
    send: vi.fn(async (message: EmailSystemMessage) => {
      sent(message);
      return { providerId: connectorId, providerMessageId: "m-1", sentAt: "2026-12-01T10:00:00.000Z" };
    }),
    findReply: vi.fn(async () => null),
    getStatus: vi.fn(async () => ({ status: "connected" as const })),
  };
}

const routing = {
  resolveConnectorId: async () => null,
  usableConnectors: allUsable,
  applyDevModeOverride: (m: EmailSystemMessage) => m,
};

type Handler = (input: unknown) => Promise<unknown>;

function staticHandler(): Handler {
  let handler: Handler | null = null;
  registerEmailPrimitives(
    {
      registerTool(name: string, _config: unknown, h: Handler) {
        if (name === "email_send") handler = h;
      },
    },
    async () => ({ userId: "u-1", orgId: "o-1" }),
  );
  return handler!;
}

function ctxHandler(): Handler {
  let handler: Handler | null = null;
  register({
    capabilities: {
      resolveProviders: (key: string) => (key === "@cinatra-ai/host:email-routing" ? [{ impl: routing }] : []),
      registerProvider: vi.fn(),
    },
    mcp: {
      registerTool: (registration: { name?: string; handler: Handler }) => {
        if (registration.name === "email_send") handler = registration.handler;
      },
    },
    authSession: { getActor: async () => ({ userId: "u-1", organizationId: "o-1" }) },
  } as never);
  return handler!;
}

function use(connector: EmailConnector): void {
  emailConnectorRegistry._clearForTests();
  emailConnectorRegistry.register(connector);
  configureEmailSystem({ ...routing, saveSentEmailObject: save } as never);
}

beforeEach(() => vi.clearAllMocks());

describe.each([
  ["the host-static module", staticHandler],
  ["register(ctx)", ctxHandler],
])("email_send inside a conversation, through %s", (_road, handlerOf) => {
  const call = async (input: Record<string, unknown>) => {
    const handler = handlerOf();
    use(current);
    return handler(input);
  };
  let current: EmailConnector;

  it.each<[string, Record<string, unknown>]>([
    ["providerThreadId", { providerThreadId: FIELDS.providerThreadId }],
    ["inReplyTo", { inReplyTo: FIELDS.inReplyTo }],
    ["references", { references: FIELDS.references }],
    ["all three", FIELDS],
  ])("hands %s to a mailbox unchanged", async (_what, fields) => {
    current = provider("fakemail", "Fakemail", true);
    await call({ ...MAIL, ...fields });
    expect(sent).toHaveBeenCalledTimes(1);
    expect(sent.mock.calls[0][0]).toMatchObject(fields);
  });

  it.each<[string, Record<string, unknown>]>([
    ["providerThreadId", { providerThreadId: FIELDS.providerThreadId }],
    ["inReplyTo", { inReplyTo: FIELDS.inReplyTo }],
    ["references", { references: FIELDS.references }],
    ["providerThreadId, with the service named", { providerThreadId: "t", connectorId: "fixedmail" }],
  ])("is refused by a sending service for %s, with nothing sent or recorded", async (_what, fields) => {
    current = provider("fixedmail", "Fixedmail", false);
    expect(await call({ ...MAIL, ...fields })).toEqual({ isError: true, content: [{ type: "text", text: REFUSAL }] });
    expect(sent).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ["no field", {}],
    ["a blank providerThreadId", { providerThreadId: "  " }],
    ["a blank inReplyTo", { inReplyTo: "" }],
    ["an empty list", { references: [] }],
    ["a list of blank texts", { references: ["", " "] }],
  ])("sends as before with %s, from either kind of provider", async (_what, fields) => {
    for (const mailbox of [true, false]) {
      vi.clearAllMocks();
      current = provider(mailbox ? "fakemail" : "fixedmail", mailbox ? "Fakemail" : "Fixedmail", mailbox);
      await call({ ...MAIL, ...fields });
      expect(sent).toHaveBeenCalledTimes(1);
      for (const key of Object.keys(FIELDS)) expect(sent.mock.calls[0][0]).not.toHaveProperty(key);
    }
  });

  it("leaves the blank entries of a list out", async () => {
    current = provider("fakemail", "Fakemail", true);
    await call({ ...MAIL, references: ["", "<a@mail.example>"] });
    expect(sent.mock.calls[0][0].references).toEqual(["<a@mail.example>"]);
  });
});
