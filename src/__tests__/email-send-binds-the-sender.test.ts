import { describe, it, expect, vi, beforeEach } from "vitest";

// `mcp/module.ts`, `register.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));

import { registerEmailPrimitives } from "../mcp/module";
import { register } from "../register";
import type { EmailConnector, EmailSendReceipt, EmailSystemMessage } from "../contract";

// cinatra#4860: the publish card shows the From the person approves, and the
// host fills `fromEmail` from that row on an agent run. The mail goes out from
// that address, or the call is refused with nothing sent: never from another
// mailbox.

let provider: EmailConnector;

const RECEIPT: EmailSendReceipt = {
  providerId: "fakemail",
  providerMessageId: "m-1",
  sentAt: "2026-12-01T10:00:00.000Z",
};

// The acting person's mailbox and the one address they may send as.
const OWN = ["me@example.com", "alias@example.com"];

// What reaches the wire: the From and the person whose account sends.
const transport = vi.fn((_from: string, _userId: string | undefined) => undefined);

// A provider that sends from a named address like Gmail does: the person's own
// account or one of its send-as addresses; any other address is refused
// before the transport runs.
function ownMailboxProvider(): EmailConnector {
  return {
    definition: {
      connectorId: "fakemail",
      name: "Fakemail",
      slug: "fakemail",
      description: "",
      settingsHref: "/connectors/fakemail",
      supportsCustomFrom: true,
      connectionScope: "user",
    },
    send: vi.fn(async (msg: EmailSystemMessage, options?: { userId?: string }) => {
      const from = msg.fromEmail ?? OWN[0];
      if (!OWN.includes(from)) throw new Error(`Fakemail cannot send as ${from}.`);
      transport(from, options?.userId);
      return RECEIPT;
    }),
    findReply: vi.fn(async () => null),
    getStatus: vi.fn(async () => ({ status: "connected" as const, accountEmail: OWN[0] })),
    listFromAddresses: vi.fn(async () => [{ email: OWN[1] }]),
  };
}

// A provider that always sends from its own configured address (like Resend).
function fixedFromProvider(supportsCustomFrom?: false): EmailConnector {
  return {
    definition: {
      connectorId: "fixedmail",
      name: "Fixedmail",
      slug: "fixedmail",
      description: "",
      settingsHref: "/connectors/fixedmail",
      ...(supportsCustomFrom === false ? { supportsCustomFrom } : {}),
    },
    send: vi.fn(async (_msg: EmailSystemMessage, options?: { userId?: string }) => {
      transport("noreply@instance.example", options?.userId);
      return RECEIPT;
    }),
    findReply: vi.fn(async () => null),
    getStatus: vi.fn(async () => ({ status: "connected" as const, accountEmail: "noreply@instance.example" })),
    // Listed, and still never what it sends from.
    listFromAddresses: vi.fn(async () => [{ email: "alias@example.com" }]),
  };
}

type Handler = (input: unknown, extra?: unknown) => Promise<unknown>;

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
  const routing = { applyDevModeOverride: (m: EmailSystemMessage) => m };
  register({
    capabilities: {
      resolveProviders: (key: string) => ({
          "@cinatra-ai/host:email-routing": [{ impl: routing }],
          "@cinatra-ai/host:connector-access": [{ impl: { mayUseConnector: async () => ({ allowed: true }) } }],
          "email-send": [{ packageName: "@example/provider", impl: provider }],
        })[key] ?? [],
      registerProvider: vi.fn(),
    },
    mcp: {
      registerTool: (registration: { handler: Handler }) => {
        handler = registration.handler;
      },
    },
    authSession: { getActor: async () => ({ userId: "u-1", organizationId: "o-1" }) },
  } as never);
  return handler!;
}

// The facade is configured by register(ctx) on both roads, as in the host.
function useProvider(connector: EmailConnector): void {
  provider = connector;
  ctxHandler();
}

// The call an agent run's step sends after the host filled it from the card.
const runCall = {
  artifactId: "a-1",
  representationRevisionId: "r-1",
  to: "ada@example.com",
  subject: "Hello",
  textBody: "Body",
  fromEmail: "alias@example.com",
};

beforeEach(() => transport.mockClear());

describe("email_send sends from the approved From or not at all (cinatra#4860)", () => {
  for (const [path, handlerOf] of [
    ["the host-static module", staticHandler],
    ["register(ctx)", ctxHandler],
  ] as const) {
    it(`${path}: a filled run call sends from the named mailbox of the acting person`, async () => {
      useProvider(ownMailboxProvider());
      const handler = handlerOf();
      await handler(runCall, {});
      expect(transport.mock.calls).toEqual([["alias@example.com", "u-1"]]);
    });

    it(`${path}: an address the person has no mailbox for is refused, nothing sent`, async () => {
      useProvider(ownMailboxProvider());
      const handler = handlerOf();
      await expect(handler({ ...runCall, fromEmail: "ceo@other.example" }, {})).rejects.toThrow(
        "sends from ceo@other.example",
      );
      expect(transport).not.toHaveBeenCalled();
    });

    for (const declared of [undefined, false] as const) {
      it(`${path}: a sender that always uses its own address (supportsCustomFrom ${String(declared)}) refuses a named From, nothing sent`, async () => {
        useProvider(fixedFromProvider(declared));
        const handler = handlerOf();
        await expect(handler(runCall, {})).rejects.toThrow(
          "No email was sent: no mailbox or sending service you can use sends from alias@example.com",
        );
        expect(transport).not.toHaveBeenCalled();
      });
    }

    it(`${path}: a chat call without a sender still sends from the one provider's own address`, async () => {
      useProvider(fixedFromProvider(false));
      const handler = handlerOf();
      const { fromEmail: _omitted, artifactId: _a, representationRevisionId: _r, ...chat } = runCall;
      await handler(chat, {});
      expect(transport.mock.calls).toEqual([["noreply@instance.example", "u-1"]]);
    });
  }
});
