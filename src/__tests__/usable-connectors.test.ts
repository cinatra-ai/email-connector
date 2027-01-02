import { beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "../register";

vi.mock("server-only", () => ({}));

const mail = { to: "reader@example.com", subject: "Hello", textBody: "Body" };
const signedIn = { userId: "ada", organizationId: "org" };
const reply = { recipientEmail: "reader@example.com", senderEmail: "ada@example.com", sentAfter: "2026-01-01T00:00:00Z" };

function connector(id: string) {
  return {
    definition: { connectorId: id, name: id, supportsCustomFrom: true, connectionScope: "user" },
    send: vi.fn(async () => ({ providerId: id, providerMessageId: "m", sentAt: "2026-01-01T00:00:00Z" })),
    getStatus: vi.fn(async () => ({ status: "connected", accountEmail: `${id}@example.com` })),
    listFromAddresses: vi.fn(async () => [{ email: `${id}@example.com` }]),
    findReply: vi.fn(async () => null),
  };
}

type ToolName = "email_send" | "email_sender_addresses_list" | "email_replies_check";
type Handler = (input: unknown) => Promise<unknown>;

let first: ReturnType<typeof connector>;
let second: ReturnType<typeof connector>;
beforeEach(() => {
  first = connector("first");
  second = connector("second");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

/** The registered tools. `allowed` names the packages that the person may use. */
function tools(
  allowed: string[],
  { actor = signedIn as object | null, mayUseConnector = undefined as unknown, routed = null as string | null } = {},
) {
  const asked = vi.fn(async ({ packageName }: { packageName: string }) => ({ allowed: allowed.includes(packageName) }));
  const routing = {
    resolveConnectorId: async ({ explicitConnectorId }: { explicitConnectorId?: string }) => explicitConnectorId ?? routed,
    applyDevModeOverride: (msg: unknown) => msg,
  };
  const providers: Record<string, unknown[]> = {
    "@cinatra-ai/host:email-routing": [{ packageName: "@example/host", impl: routing }],
    "@cinatra-ai/host:connector-access":
      mayUseConnector === null ? [] : [{ packageName: "@example/host", impl: { mayUseConnector: mayUseConnector ?? asked } }],
    "email-send": [
      { packageName: "@example/first", impl: first },
      { packageName: "@example/second", impl: second },
    ],
  };
  const handlers = {} as Record<ToolName, Handler>;
  register({
    capabilities: { resolveProviders: (key: string) => providers[key] ?? [], registerProvider: vi.fn() },
    authSession: { getActor: async () => actor },
    mcp: {
      registerTool(tool: { name: ToolName; handler: Handler }) {
        handlers[tool.name] = tool.handler;
      },
    },
  } as never);
  return { ...handlers, asked };
}

const notSent = (text: string) => ({ isError: true, content: [{ type: "text", text: expect.stringContaining(text) }] });
const notAMember = async () => ({ allowed: false, reason: "not_a_member" });
const nothingSent = () => {
  expect(first.send).not.toHaveBeenCalled();
  expect(second.send).not.toHaveBeenCalled();
};

describe("email_send", () => {
  it("sends through the first connector that the person may use", async () => {
    const { email_send, asked } = tools(["@example/second"]);
    await email_send(mail);
    expect(first.send).not.toHaveBeenCalled();
    expect(second.send).toHaveBeenCalledOnce();
    expect(asked).toHaveBeenCalledWith({ packageName: "@example/first", userId: "ada", orgId: "org" });
  });

  it("refuses a named connector that the person may not use, and no other one sends", async () => {
    const { email_send } = tools(["@example/second"]);
    expect(await email_send({ ...mail, connectorId: "first" })).toEqual(notSent("this person may not use first"));
    nothingSent();
  });

  it("refuses a connector that the host's routing names and the person may not use, and no other one sends", async () => {
    const { email_send } = tools(["@example/second"], { routed: "first" });
    expect(await email_send(mail)).toEqual(notSent("this person may not use first"));
    nothingSent();
  });

  it("does not ask a mailbox that the person may not use for its addresses", async () => {
    const { email_send } = tools(["@example/second"]);
    await email_send({ ...mail, fromEmail: "first@example.com" });
    expect(first.listFromAddresses).not.toHaveBeenCalled();
    expect(first.send).not.toHaveBeenCalled();
  });

  it("sends nothing when the person may use no connector", async () => {
    expect(await tools([]).email_send(mail)).toEqual(notSent("may use none of the email connectors"));
    nothingSent();
  });

  it("sends nothing for someone who is not a member of the organization, and says so", async () => {
    const answer = await tools([], { mayUseConnector: notAMember }).email_send(mail);
    expect(answer).toEqual(notSent("this person is not a member of the organization"));
    expect(JSON.stringify(answer)).not.toContain("administrator");
    nothingSent();
  });

  it("sends nothing when the host has no such service", async () => {
    const { email_send } = tools([], { mayUseConnector: null });
    expect(await email_send(mail)).toEqual(notSent("cannot say who may use an email connector"));
    nothingSent();
  });

  it("sends nothing when the answer for one connector cannot be read", async () => {
    const mayUseConnector = async ({ packageName }: { packageName: string }) => {
      if (packageName === "@example/first") throw new Error("no database");
      return { allowed: true };
    };
    expect(await tools([], { mayUseConnector }).email_send(mail)).toEqual(notSent("it could not be read"));
    nothingSent();
  });

  it.each([
    ["no person", null],
    ["a blank person", { userId: " ", organizationId: "org" }],
    ["no organization", { userId: "ada" }],
  ])("sends nothing for a call with %s", async (_what, actor) => {
    const { email_send } = tools(["@example/first", "@example/second"], { actor });
    expect(await email_send(mail)).toEqual(notSent("names no person in an organization"));
    nothingSent();
  });
});

describe("the reading tools", () => {
  it("email_sender_addresses_list lists only connectors that the person may use", async () => {
    const answer = JSON.stringify(await tools(["@example/second"]).email_sender_addresses_list({}));
    expect(answer).toContain("second@example.com");
    expect(answer).not.toContain("first@example.com");
    expect(first.listFromAddresses).not.toHaveBeenCalled();
  });

  it.each([
    ["may use no connector", undefined, "may use none of the email connectors"],
    ["is not a member", notAMember, "is not a member of the organization"],
  ])("both give the reason to a person who %s", async (_who, mayUseConnector, reason) => {
    const handlers = tools([], { mayUseConnector });
    expect(await handlers.email_sender_addresses_list({})).toEqual({
      items: [], total: 0, reason: expect.stringContaining(reason),
    });
    expect(await handlers.email_replies_check({ entries: [reply] })).toMatchObject({
      items: [{ answer: "cannot_tell", reason: expect.stringContaining(reason) }],
    });
  });

  it("email_replies_check does not read a mailbox that the person may not use", async () => {
    await tools(["@example/second"]).email_replies_check({ entries: [reply] });
    expect(first.getStatus).not.toHaveBeenCalled();
    expect(first.findReply).not.toHaveBeenCalled();
    expect(second.getStatus).toHaveBeenCalled();
  });

  it.each(["email_sender_addresses_list", "email_replies_check"] as const)(
    "%s reads no mailbox when the host has no such service",
    async (name) => {
      const input = name === "email_replies_check" ? { entries: [reply] } : {};
      await expect(tools([], { mayUseConnector: null })[name](input)).rejects.toThrow("cannot say who may use");
      expect(first.getStatus).not.toHaveBeenCalled();
      expect(first.listFromAddresses).not.toHaveBeenCalled();
    },
  );
});
