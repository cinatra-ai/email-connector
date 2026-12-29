import { describe, it, expect, vi, beforeEach } from "vitest";

// `mcp/module.ts`, `register.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));

// The mocked transport: what the email_send handler hands to the facade.
const sendSpy = vi.fn(async (..._args: unknown[]) => ({
  providerId: "test",
  providerMessageId: "m1",
  sentAt: "2026-01-01T00:00:00.000Z",
}));
vi.mock("../facade", () => ({
  configureEmailSystem: vi.fn(),
  sendEmailThroughSystem: (...args: unknown[]) => sendSpy(...args),
}));

import { registerEmailPrimitives } from "../mcp/module";
import { register } from "../register";

type Handler = (input: unknown) => Promise<unknown>;

function staticHandler(): Handler {
  let handler: Handler | undefined;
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
  let handler: Handler | undefined;
  const routing = { resolveConnectorId: vi.fn(), applyDevModeOverride: vi.fn() };
  register({
    capabilities: {
      resolveProviders: (key: string) => (key === "@cinatra-ai/host:email-routing" ? [{ impl: routing }] : []),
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

// A chat call: the model gives every value itself.
const CHAT_CALL = {
  to: ["ada@example.com", "bob@example.com"],
  subject: "Hello",
  textBody: "The body.",
  cc: ["cc@example.com"],
  replyTo: "reply@example.com",
  fromName: "Sender",
  connectorId: "conn-1",
};

// The transport call the handler made for CHAT_CALL before cinatra#4860.
const CHAT_TRANSPORT_CALL = [
  {
    to: ["ada@example.com", "bob@example.com"],
    subject: "Hello",
    textBody: "The body.",
    cc: ["cc@example.com"],
    bcc: undefined,
    replyTo: "reply@example.com",
    fromName: "Sender",
    fromEmail: undefined,
  },
  { connectorId: "conn-1", senderIdentityId: undefined, userId: "u-1", orgId: "o-1" },
  { failed: false }, // this send's own note of its provider call
];

describe("email_send needs a recipient, a subject and a body, whoever calls (cinatra#4860)", () => {
  beforeEach(() => sendSpy.mockClear());

  for (const [path, read] of [
    ["the host-static module", staticHandler],
    ["register(ctx)", ctxHandler],
  ] as const) {
    it(`${path}: a chat call with every value sends exactly as before`, async () => {
      await read()(CHAT_CALL);
      expect(sendSpy).toHaveBeenCalledTimes(1);
      expect(sendSpy.mock.calls[0]).toEqual(CHAT_TRANSPORT_CALL);
    });

    it(`${path}: a filled agent-run call sends to its one recipient`, async () => {
      await read()({
        artifactId: "a-1",
        representationRevisionId: "r-1",
        to: "ada@example.com",
        subject: "Hello",
        textBody: "The approved text.",
      });
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const message = sendSpy.mock.calls[0][0] as { to: unknown; subject: unknown; textBody: unknown };
      expect(message.to).toEqual(["ada@example.com"]);
      expect(message.subject).toBe("Hello");
      expect(message.textBody).toBe("The approved text.");
    });

    it(`${path}: a call that names only the item sends nothing and names what is missing`, async () => {
      expect(await read()({ artifactId: "a-1", representationRevisionId: "r-1" })).toEqual({
        isError: true,
        content: [{ type: "text", text: "email_send: no email was sent: the call has no to, subject, textBody." }],
      });
      expect(sendSpy).not.toHaveBeenCalled();
    });

    for (const [missing, call] of [
      ["to", { subject: "Hello", textBody: "Body" }],
      ["subject", { to: ["ada@example.com"], textBody: "Body" }],
      ["textBody", { to: "ada@example.com", subject: "Hello" }],
      ["subject", { to: "ada@example.com", subject: "   ", textBody: "Body" }],
      ["to", { to: ["  "], subject: "Hello", textBody: "Body" }],
    ] as const) {
      it(`${path}: a call without ${missing} (${JSON.stringify(call)}) sends nothing`, async () => {
        expect(await read()(call)).toEqual({
          isError: true,
          content: [{ type: "text", text: `email_send: no email was sent: the call has no ${missing}.` }],
        });
        expect(sendSpy).not.toHaveBeenCalled();
      });
    }
  }
});
