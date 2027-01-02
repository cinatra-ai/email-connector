import { beforeEach, describe, expect, it, vi } from "vitest";

// `mcp/module.ts`, `register.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));

import { configureEmailSystem, sendEmailThroughSystem } from "../facade";
import { emailConnectorRegistry } from "../registry";
import { registerEmailPrimitives } from "../mcp/module";
import { register } from "../register";
import type { EmailConnector, EmailSystemMessage } from "../contract";
import { allUsable } from "./open-access";

// cinatra#7117: `email_send` answers with a tool error exactly when it is certain
// that no email was sent. Every other failure is thrown, because the provider may
// have taken the email.

const MAIL = { to: ["ada@example.com"], subject: "Hello", textBody: "body" };
const send = vi.fn();
const signedIn = vi.fn(async () => {});
const mailbox = {
  definition: {
    connectorId: "fakemail",
    name: "Fakemail",
    slug: "fakemail",
    description: "",
    settingsHref: "/connectors/fakemail",
  },
  send,
  findReply: vi.fn(async () => null),
  getStatus: vi.fn(async () => ({ status: "connected" as const })),
} as unknown as EmailConnector;
const routing = {
  resolveConnectorId: async () => null,
  usableConnectors: allUsable,
  applyDevModeOverride: (m: EmailSystemMessage) => m,
};

type Handler = (input: unknown) => Promise<unknown>;

function staticHandler(): Handler {
  let handler: Handler | undefined;
  registerEmailPrimitives(
    {
      registerTool(name: string, _config: unknown, h: Handler) {
        if (name === "email_send") handler = h;
      },
    },
    async () => (await signedIn(), { userId: "u-1", orgId: "o-1" }),
  );
  return handler!;
}

function ctxHandler(): Handler {
  let handler: Handler | undefined;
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
    authSession: { getActor: async () => (await signedIn(), { userId: "u-1", organizationId: "o-1" }) },
  } as never);
  return handler!;
}

const failure = (status: unknown) => Object.assign(new Error("ada@example.com: message 18c2 refused"), { status });

const SENT = { sent: true, providerId: "fakemail", providerMessageId: "m-1", sentAt: "2026-12-01T10:00:00.000Z" };

// The static module builds the whole tool answer; the host wraps the bare
// receipt of register(ctx) itself.
describe.each([
  [
    "the host-static module",
    staticHandler,
    { content: [{ type: "text", text: expect.any(String) }], structuredContent: SENT },
  ],
  ["register(ctx)", ctxHandler, SENT],
])("email_send says when no email was sent, through %s (cinatra#7117)", (_road, handlerOf, sentAnswer) => {
  const call = (input: Record<string, unknown> = MAIL, connectors = [mailbox]) => {
    const handler = handlerOf();
    emailConnectorRegistry._clearForTests();
    for (const connector of connectors) emailConnectorRegistry.register(connector);
    configureEmailSystem(routing as never);
    return handler(input);
  };
  beforeEach(() => {
    vi.clearAllMocks();
    routing.resolveConnectorId = async () => null;
  });

  it.each([
    [400, "No email was sent: the mail provider refused the email."],
    [401, "No email was sent: the mail provider did not accept the sign-in. Connect the mailbox again."],
    [403, "No email was sent: the mail provider does not allow this sender to send it."],
    [404, "No email was sent: the mail provider refused the email."],
    [413, "No email was sent: the email is too large for the mail provider."],
    [422, "No email was sent: the mail provider refused the email."],
    [429, "No email was sent: the mail provider takes no more emails from this sender for now. Try again later."],
  ])("a refusal with the status %d is answered in fixed words only", async (status, text) => {
    send.mockRejectedValue(failure(status));
    // Exactly these two fields: an answer with data would count as a result.
    expect(await call()).toStrictEqual({ isError: true, content: [{ type: "text", text }] });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it.each([408, 409, 499, 399, 500, 503, 404.5, "404", undefined])("a failure with the status %s is thrown unchanged", async (status) => {
    const error = failure(status);
    send.mockRejectedValue(error);
    await expect(call()).rejects.toBe(error);
  });

  // The caller has to get the provider's error, not the one from reading it.
  it("an error whose status cannot be read is thrown as the same object", async () => {
    const read = vi.fn(() => {
      throw new Error("the status cannot be read");
    });
    const error = Object.defineProperty(new Error("connection lost"), "status", { get: read });
    send.mockRejectedValue(error);
    const thrown = await call().then(
      () => "answered",
      (e: unknown) => e,
    );
    expect(thrown).toBe(error);
    expect(read).toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(1);
  });

  // Only the provider's own answer is read as its refusal.
  it.each([401, 429])("a failure with the status %d from before the provider is asked is thrown unchanged", async (status) => {
    const error = failure(status);
    signedIn.mockRejectedValueOnce(error);
    await expect(call()).rejects.toBe(error);
    routing.resolveConnectorId = async () => Promise.reject(error);
    await expect(call()).rejects.toBe(error);
    routing.resolveConnectorId = async () => null;
    expect(signedIn).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  // A provider and a lookup can share one cached error object.
  it("the same error is a refusal only in the send whose provider gave it", async () => {
    const error = failure(401);
    const refusal = {
      isError: true,
      content: [{ type: "text", text: "No email was sent: the mail provider did not accept the sign-in. Connect the mailbox again." }],
    };
    send.mockRejectedValue(error);
    expect(await call()).toEqual(refusal);
    signedIn.mockRejectedValueOnce(error);
    await expect(call()).rejects.toBe(error);
    routing.resolveConnectorId = async () => Promise.reject(error);
    await expect(call()).rejects.toBe(error);
    routing.resolveConnectorId = async () => null;
    expect(send).toHaveBeenCalledTimes(1);
    expect(await call()).toEqual(refusal);
  });

  it("two sends at the same time do not share where an error came from", async () => {
    const error = failure(401);
    let failLookup!: (reason: Error) => void;
    signedIn.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => (failLookup = reject)));
    const waiting = call();
    send.mockRejectedValue(error);
    expect(await call()).toHaveProperty("isError", true);
    failLookup(error);
    await expect(waiting).rejects.toBe(error);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("a thrown value that is no error is thrown unchanged, also with a status", async () => {
    const thrown = { status: 404 };
    send.mockRejectedValue(thrown);
    await expect(call()).rejects.toBe(thrown);
  });

  it.each([
    ["a missing value", { to: ["ada@example.com"], textBody: "body" }, [mailbox], "email_send: no email was sent: the call has no subject."],
    [
      "a sender address the service cannot use",
      { ...MAIL, fromEmail: "bob@example.com" },
      [mailbox],
      "@cinatra-ai/email-connector: no email was sent: Fakemail cannot send from bob@example.com. Connect a mailbox that sends from that address.",
    ],
    [
      "an answer in a conversation through a sending service",
      { ...MAIL, providerThreadId: "t-1" },
      [mailbox],
      "@cinatra-ai/email-connector: no email was sent: Fakemail cannot answer inside a conversation. " +
        "Send from a mailbox, or leave out providerThreadId, inReplyTo and references.",
    ],
    ["no provider", MAIL, [], /no email connector is registered/],
    ["a provider that is not there", { ...MAIL, connectorId: "other" }, [mailbox], /no email connector registered for id "other"/],
  ])("the connector's own refusal for %s is answered, no provider is asked", async (_what, input, connectors, text) => {
    routing.resolveConnectorId = (async (opts?: { explicitConnectorId?: string }) => opts?.explicitConnectorId ?? null) as never;
    const answer = await call(input, connectors);
    expect(answer).toStrictEqual({
      isError: true,
      content: [{ type: "text", text: typeof text === "string" ? text : expect.stringMatching(text) }],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("the connector's own refusal is answered when it is not configured, no provider is asked", async () => {
    const handler = handlerOf();
    Reflect.set(globalThis, Symbol.for("@cinatra-ai/email-connector:facade-deps/v1"), null);
    expect(await handler(MAIL)).toStrictEqual({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("email system not configured") }],
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("a sent email is answered as before", async () => {
    send.mockResolvedValue({ providerId: "fakemail", providerMessageId: "m-1", sentAt: "2026-12-01T10:00:00.000Z" });
    const answer = (await call()) as { content?: { text: string }[] };
    expect(answer).toStrictEqual(sentAnswer);
    if (answer.content) expect(JSON.parse(answer.content[0].text)).toStrictEqual(SENT);
  });
});

it("the facade still throws a refusal: only the tool answers it (cinatra#7117)", async () => {
  emailConnectorRegistry._clearForTests();
  emailConnectorRegistry.register(mailbox);
  configureEmailSystem(routing as never);
  const error = failure(403);
  send.mockRejectedValue(error);
  await expect(sendEmailThroughSystem(MAIL)).rejects.toBe(error);
  emailConnectorRegistry._clearForTests();
  await expect(sendEmailThroughSystem(MAIL)).rejects.toThrow("no email connector is registered");
});
