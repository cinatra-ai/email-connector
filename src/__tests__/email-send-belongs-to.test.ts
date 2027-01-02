import { beforeEach, describe, expect, it, vi } from "vitest";

// `mcp/module.ts`, `register.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));

import { configureEmailSystem } from "../facade";
import { emailConnectorRegistry } from "../registry";
import { registerEmailPrimitives } from "../mcp/module";
import { register } from "../register";
import type { EmailConnector, EmailSystemMessage } from "../contract";
import { allUsable } from "./open-access";

// cinatra#6809: a sent email can be traced to what it was sent for. The reference
// goes to the sent-email record only: never to the mail provider.

const MAIL = { to: ["ada@example.com"], subject: "Hello", textBody: "body" };
const RECEIPT = { providerId: "fakemail", providerMessageId: "m-1", sentAt: "2026-12-01T10:00:00.000Z" };
const send = vi.fn(async () => RECEIPT);
const save = vi.fn(async (_input: Record<string, unknown>) => {});
const chooseMailbox = vi.fn(async () => null);
const mailbox = {
  definition: { connectorId: "fakemail", name: "Fakemail", slug: "fakemail", description: "", settingsHref: "/connectors/fakemail" },
  send,
  findReply: vi.fn(async () => null),
  getStatus: vi.fn(async () => ({ status: "connected" as const })),
} as unknown as EmailConnector;
const routing = {
  resolveConnectorId: chooseMailbox,
  usableConnectors: allUsable,
  applyDevModeOverride: (m: EmailSystemMessage) => m,
  saveSentEmailObject: save,
};

type Tool = { handler: (input: unknown) => Promise<unknown>; outward: unknown };

function staticTool(): Tool {
  let tool: Tool | undefined;
  registerEmailPrimitives(
    {
      registerTool(name: string, config: { outward: unknown }, handler: Tool["handler"]) {
        if (name === "email_send") tool = { handler, outward: config.outward };
      },
    },
    async () => ({ userId: "u-1", orgId: "o-1" }),
  );
  return tool!;
}

function ctxTool(): Tool {
  let tool: Tool | undefined;
  register({
    capabilities: {
      resolveProviders: (key: string) => (key === "@cinatra-ai/host:email-routing" ? [{ impl: routing }] : []),
      registerProvider: vi.fn(),
    },
    mcp: {
      registerTool: (registration: Tool & { name?: string }) => {
        if (registration.name === "email_send") tool = registration;
      },
    },
    authSession: { getActor: async () => ({ userId: "u-1", organizationId: "o-1" }) },
  } as never);
  return tool!;
}

describe.each([
  ["the host-static module", staticTool],
  ["register(ctx)", ctxTool],
])("email_send keeps what the email belongs to, through %s (cinatra#6809)", (_road, toolOf) => {
  /** Sends, and returns what each of the three was handed. */
  const sent = async (extra: Record<string, unknown>) => {
    const { handler } = toolOf();
    emailConnectorRegistry._clearForTests();
    emailConnectorRegistry.register(mailbox);
    configureEmailSystem(routing as never);
    vi.clearAllMocks();
    const answer = await handler({ ...MAIL, ...extra });
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    return { answer, provider: send.mock.calls, choice: chooseMailbox.mock.calls, record: save.mock.calls[0]![0] };
  };
  beforeEach(() => vi.clearAllMocks());

  it("the record names the reference, and nothing else changes", async () => {
    const without = await sent({});
    const withReference = await sent({ belongsTo: "ref-1" });
    expect(withReference).toEqual({ ...without, record: { ...without.record, correlation: { campaignId: "ref-1" } } });
    expect(JSON.stringify([withReference.answer, withReference.provider, withReference.choice])).not.toContain("ref-1");
  });

  it.each([{}, { belongsTo: undefined }, { belongsTo: "" }, { belongsTo: " \n" }])("a send with %j names none and is as before", async (extra) => {
    const { provider, record } = await sent(extra);
    expect(provider).toEqual([[expect.objectContaining(MAIL), { userId: "u-1" }]]);
    expect(provider[0]![0 as never]).not.toHaveProperty("belongsTo");
    expect(Object.keys(record).sort()).toEqual(["msg", "receipt", "routing"]);
  });

  it("asks the host to fill the reference from the step input of that name, beside the approved values", () => {
    expect(toolOf().outward).toMatchObject({
      bind: { belongsTo: { input: "belongsTo" }, revisionText: "textBody", fromRow: { fromEmail: { input: "senderEmail" } } },
    });
  });
});
