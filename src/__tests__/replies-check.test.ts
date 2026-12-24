import { afterEach, describe, it, expect, vi } from "vitest";
import { z } from "zod";

// `register.ts`, `mcp/module.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));

import { register } from "../register";
import { registerEmailPrimitives } from "../mcp/module";

// cinatra#6836: `email_replies_check` tells for up to 50 recipients whether
// each has answered since a given time. The lookup goes through the real facade
// here; only the providers are made up. "Not answered" needs a real read of the
// mailbox that sends from the entry's address; everything else that is no
// answer is "cannot tell" with a reason.

const SINCE = "2026-01-10T09:00:00.000Z";
const ANSWERED_AT = "2026-01-12T08:30:00.000Z";
const MAIL_TEXT = "Thank you, let us talk on Monday";

type Reply = {
  providerId: string;
  providerMessageId: string;
  fromEmail: string;
  subject: string;
  snippet?: string;
  receivedAt: string;
};
type FindReply = (opts: {
  recipientEmail: string;
  sentAfter?: string;
  providerThreadId?: string;
  userId?: string;
}) => Promise<Reply | null>;

/** A person's mailbox in which the given recipients have answered. */
function mailbox(
  id: string,
  opts: { account?: string; aliases?: string[]; answeredBy?: string[]; findReply?: FindReply; scope?: string } = {},
) {
  const findReply: FindReply =
    opts.findReply ??
    (async ({ recipientEmail }) =>
      opts.answeredBy?.includes(recipientEmail)
        ? {
            providerId: id,
            providerMessageId: "m-1",
            fromEmail: recipientEmail,
            subject: `Re: ${MAIL_TEXT}`,
            snippet: MAIL_TEXT,
            receivedAt: ANSWERED_AT,
          }
        : null);
  return {
    definition: { connectorId: id, name: id, connectionScope: opts.scope ?? "user" },
    send: vi.fn(),
    findReply: vi.fn(findReply),
    getStatus: vi.fn(async () => ({ status: "connected", accountEmail: opts.account ?? "me@example.com" })),
    listFromAddresses: vi.fn(async () => (opts.aliases ?? []).map((email) => ({ email }))),
  };
}

type Registered = Record<string, unknown> & {
  inputSchema: z.ZodType;
  handler: (input: unknown) => Promise<unknown>;
};

function registerWith(providers: unknown[], actor: { userId?: string } | null = { userId: "u1" }): Registered {
  const tools: Array<Record<string, unknown>> = [];
  const routing = {
    resolveConnectorId: async (opts: { explicitConnectorId?: string }) => opts.explicitConnectorId ?? null,
    applyDevModeOverride: vi.fn(),
  };
  const ctx = {
    capabilities: {
      resolveProviders: (key: string) =>
        key === "@cinatra-ai/host:email-routing"
          ? [{ impl: routing }]
          : key === "email-send"
            ? providers.map((impl, index) => ({ packageName: `provider-${index}`, impl }))
            : [],
      registerProvider: vi.fn(),
    },
    mcp: { registerTool: (registration: Record<string, unknown>) => void tools.push(registration) },
    authSession: { getActor: async () => actor },
  };
  register(ctx as never);
  const tool = tools.find((t) => t.name === "email_replies_check");
  expect(tool).toBeDefined();
  return tool as Registered;
}

const entry = (recipientEmail: string, more: Record<string, unknown> = {}) => ({
  recipientEmail,
  senderEmail: "me@example.com",
  sentAfter: SINCE,
  ...more,
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("email_replies_check: the registration", () => {
  it("is a read tool a flow step may call without a model, marked read-only", () => {
    const tool = registerWith([]);
    expect(tool.outward).toBe("none");
    expect(tool.passthroughStep).toBe("read");
    expect(tool.annotations).toEqual({
      title: "Check whether recipients have answered",
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    expect(() => z.toJSONSchema(tool.inputSchema)).not.toThrow();
  });

  it("is registered by register(ctx) only, not by the module road", () => {
    const names: string[] = [];
    registerEmailPrimitives({ registerTool: (name: string) => void names.push(name) });
    expect(names).not.toContain("email_replies_check");
  });
});

describe("email_replies_check: the answers", () => {
  it("answers a flow step's call for several recipients, in their order, without any mail text", async () => {
    const gmail = mailbox("gmail", { answeredBy: ["ada@example.org"] });
    const tool = registerWith([gmail]);
    // As the host calls it for a flow step: the schema's own output, no model.
    const input = tool.inputSchema.parse({
      entries: [
        entry("ada@example.org", { providerThreadId: "t-1" }),
        entry("bob@example.org", { providerThreadId: " " }),
      ],
    });
    const result = await tool.handler(input);
    expect(result).toEqual({
      items: [
        {
          recipientEmail: "ada@example.org",
          senderEmail: "me@example.com",
          answer: "answered",
          answeredAt: ANSWERED_AT,
        },
        { recipientEmail: "bob@example.org", senderEmail: "me@example.com", answer: "not_answered" },
      ],
      total: 2,
    });
    expect(JSON.stringify(result)).not.toContain(MAIL_TEXT);
    const asked = { sentAfter: SINCE, userId: "u1" };
    expect(gmail.findReply).toHaveBeenCalledWith({
      ...asked,
      recipientEmail: "ada@example.org",
      providerThreadId: "t-1",
    });
    expect(gmail.findReply).toHaveBeenCalledWith({
      ...asked,
      recipientEmail: "bob@example.org",
      providerThreadId: undefined,
    });
    expect(gmail.send).not.toHaveBeenCalled();
  });

  it("cannot tell for the one entry whose read fails, and still answers the others", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const gmail = mailbox("gmail", {
      findReply: async ({ recipientEmail }) => {
        if (recipientEmail === "ada@example.org") throw new Error("quota");
        return null;
      },
    });
    const result = await registerWith([gmail]).handler({
      entries: [entry("ada@example.org"), entry("bob@example.org")],
    });
    expect(result).toMatchObject({
      items: [
        { answer: "cannot_tell", reason: expect.stringContaining("gmail mailbox could not be read") },
        { answer: "not_answered" },
      ],
    });
  });

  it("cannot tell when the mailbox's own addresses cannot be read", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const gmail = mailbox("gmail");
    gmail.getStatus.mockRejectedValue(new Error("down"));
    const result = await registerWith([gmail]).handler({ entries: [entry("ada@example.org")] });
    expect(result).toMatchObject({
      items: [{ answer: "cannot_tell", reason: expect.stringContaining("could not be read") }],
    });
    expect(gmail.findReply).not.toHaveBeenCalled();
  });

  it("cannot tell with a provider that cannot read a person's mail, although it reports no reply", async () => {
    const sendOnly = mailbox("send-only", { scope: "instance" });
    const result = await registerWith([sendOnly]).handler({ entries: [entry("ada@example.org")] });
    expect(result).toMatchObject({
      items: [{ answer: "cannot_tell", reason: "send-only cannot read a person's mail." }],
    });
    expect(sendOnly.findReply).not.toHaveBeenCalled();
  });

  it("cannot tell when no provider is installed", async () => {
    expect(await registerWith([]).handler({ entries: [entry("ada@example.org")] })).toMatchObject({
      items: [{ answer: "cannot_tell", reason: "No email provider is installed." }],
    });
  });

  it("reads the mailbox that sends from the entry's address, whichever registered first", async () => {
    const first = mailbox("first", { account: "other@example.com" });
    const second = mailbox("second", { aliases: ["Sales@example.com"], answeredBy: ["ada@example.org"] });
    const result = await registerWith([first, second]).handler({
      entries: [entry("ada@example.org", { senderEmail: "sales@example.com" })],
    });
    expect(result).toMatchObject({ items: [{ answer: "answered", answeredAt: ANSWERED_AT }] });
    expect(first.findReply).not.toHaveBeenCalled();
  });

  it("cannot tell when no mailbox of the person sends from the entry's address", async () => {
    const gmail = mailbox("gmail");
    const result = await registerWith([gmail]).handler({
      entries: [entry("ada@example.org", { senderEmail: "someone@example.net" })],
    });
    expect(result).toMatchObject({
      items: [{ answer: "cannot_tell", reason: expect.stringContaining("someone@example.net") }],
    });
    expect(gmail.findReply).not.toHaveBeenCalled();
  });

  it("answers all of 50 entries, in their order", async () => {
    const recipients = Array.from({ length: 50 }, (_, i) => `r${i}@example.org`);
    const gmail = mailbox("gmail", { answeredBy: ["r49@example.org"] });
    const result = (await registerWith([gmail]).handler({ entries: recipients.map((r) => entry(r)) })) as {
      items: Array<{ recipientEmail: string; answer: string }>;
      total: number;
    };
    expect(result.total).toBe(50);
    expect(result.items.map((item) => item.recipientEmail)).toEqual(recipients);
    expect(result.items.map((item) => item.answer)).toEqual([...Array(49).fill("not_answered"), "answered"]);
  });
});

describe("email_replies_check: what it refuses", () => {
  const ok = entry("a@example.org");
  const refused: Array<[string, unknown, RegExp]> = [
    ["more than 50 entries", { entries: Array.from({ length: 51 }, () => ok) }, /at most 50 in one call/],
    ["no list", {}, /entries is missing/],
    ["a missing recipient", { entries: [ok, { ...ok, recipientEmail: undefined }] }, /entry 2: recipientEmail is missing/],
    ["a missing sending address", { entries: [{ ...ok, senderEmail: undefined }] }, /entry 1: senderEmail is missing/],
    ["a blank address", { entries: [entry(" ")] }, /recipientEmail is not one plain email address/],
    ["an address that carries a search", { entries: [entry("a@example.org OR b@example.org")] }, /not one plain email/],
    ["a missing time", { entries: [{ ...ok, sentAfter: undefined }] }, /sentAfter is missing/],
    ["a time that cannot be read", { entries: [{ ...ok, sentAfter: "yesterday" }] }, /sentAfter is missing or cannot be read/],
    ["a time without its zone", { entries: [{ ...ok, sentAfter: "2026-01-10T09:00:00" }] }, /with its zone/],
    ["another person, in an entry", { entries: [{ ...ok, userId: "u2" }] }, /userId/],
    ["another person, beside the list", { entries: [ok], userId: "u2" }, /userId/],
  ];
  for (const [what, input, message] of refused) {
    it(`${what}: refused in words, nothing is looked up`, async () => {
      const gmail = mailbox("gmail");
      const tool = registerWith([gmail]);
      expect(tool.inputSchema.safeParse(input).success).toBe(false);
      await expect(tool.handler(input)).rejects.toThrow(message);
      expect(gmail.findReply).not.toHaveBeenCalled();
    });
  }

  it("a call without an acting person", async () => {
    const gmail = mailbox("gmail");
    await expect(registerWith([gmail], null).handler({ entries: [ok] })).rejects.toThrow(/no acting person/);
    expect(gmail.getStatus).not.toHaveBeenCalled();
  });
});
