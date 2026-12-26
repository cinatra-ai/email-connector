// A keeps the same deliveries on main and here. B covers refusals fixed here.
// C checks that neither version lets a message leave.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "../register";
import { registerEmailPrimitives } from "../mcp/module";

vi.mock("server-only", () => ({}));

const person = "person-1";
const own = "ada@example.com";
const news = "news@example.com";
const mail = { to: "lee@example.com", subject: "Hello", textBody: "Body" };
type Delivery = [provider: string, fromEmail: string | undefined, userId: string | undefined];
const deliveries: Delivery[] = [];
const senders: string[] = [];
const saveSentEmailObject = vi.fn(async (_input: unknown) => undefined);

beforeEach(() => {
  deliveries.length = senders.length = 0;
  saveSentEmailObject.mockClear();
});

type State = "connected" | "hidden" | "unreadable" | "off" | "no key";
function provider(id: string, account: string, state: State, mailbox: boolean) {
  const off = state === "off" || state === "no key";
  return {
    packageName: "@example/" + id,
    impl: {
      definition: {
        connectorId: id, name: id, slug: id, description: "", settingsHref: "",
        connectionScope: mailbox ? "user" : "instance",
        supportsCustomFrom: mailbox,
      },
      async getStatus() {
        if (state === "unreadable") throw new Error("Cannot read state");
        return {
          status: off ? "not_connected" : "connected",
          accountEmail: state === "hidden" ? undefined : account,
        };
      },
      findReply: async () => null,
      async send(message: { fromEmail?: string }, options: { userId?: string }) {
        if (mailbox && off) throw new Error("No sender account is connected.");
        if (!mailbox && state === "no key") throw new Error(id + " is not configured (no API key)");
        // Main passes a literal blank through. It names no sender.
        const from = message.fromEmail?.trim() ? message.fromEmail : undefined;
        deliveries.push([id, from, options.userId]);
        senders.push(mailbox && from ? from : account);
        return { providerId: id, providerMessageId: "m-1", sentAt: "2026-01-01T00:00:00Z" };
      },
    },
  };
}

const mailbox = (state: State = "connected", address = own) => provider("box", address, state, true);
const other = provider("other", "sam@example.com", "connected", true);
const service = (state: State = "connected") => provider("service", news, state, false);
type Provider = ReturnType<typeof provider>;
type Handler = (input: unknown) => Promise<unknown>;
type Host = { identity?: string | Error; noOrg?: boolean };

function handlers(providers: Provider[], { identity, noOrg }: Host = {}) {
  const orgId = noOrg ? undefined : "org-1";
  const routing = {
    applyDevModeOverride: (message: unknown) => message,
    saveSentEmailObject,
    async resolveConnectorId({ explicitConnectorId, senderIdentityId }: {
      explicitConnectorId?: string;
      senderIdentityId?: string;
    }) {
      if (explicitConnectorId) return explicitConnectorId;
      if (identity instanceof Error) throw identity;
      if (senderIdentityId === "news-id") return "service";
      if (senderIdentityId === "box-id") return "box";
      return identity ?? null;
    },
  };
  const handlers = {} as Record<"register" | "module", Handler>;
  register({
    capabilities: {
      registerProvider: vi.fn(),
      resolveProviders: (key: string) => {
        if (key === "@cinatra-ai/host:email-routing") return [{ packageName: "@example/host", impl: routing }];
        return key === "email-send" ? providers : [];
      },
    },
    authSession: { getActor: async () => ({ userId: person, organizationId: orgId }) },
    mcp: {
      registerTool({ name, handler }: { name: string; handler: Handler }) {
        if (name === "email_send") handlers.register = handler;
      },
    },
  } as never);
  registerEmailPrimitives({
    registerTool(name: string, _config: unknown, handler: Handler) {
      if (name === "email_send") handlers.module = handler;
    },
  }, async () => ({ userId: person, orgId }));
  return handlers;
}

const named = { connectorId: "service" };
const ascii = "ada@example.xn--p1ai";
const unicode = "ada@пример.рф";
type Row = [name: string, providers: Provider[], call: object, leaves: Delivery, host?: Host];
function sends(rows: Row[]) {
  for (const [name, providers, call, leaves, host] of rows) {
    for (const road of ["register", "module"] as const) {
      it(road + " " + name, async () => {
        const answer = await handlers(providers, host)[road]({ ...mail, ...call });
        expect(deliveries).toEqual([leaves]);
        const [id, fromEmail] = leaves;
        const receipt = { providerId: id, providerMessageId: "m-1", sentAt: "2026-01-01T00:00:00Z" };
        if (road === "module") {
          const { structuredContent, content } = answer as { structuredContent: unknown; content: { text: string }[] };
          expect(structuredContent).toMatchObject(receipt);
          expect(content).toEqual([{ type: "text", text: expect.any(String) }]);
          expect(JSON.parse(content[0].text)).toEqual(structuredContent);
        } else {
          expect(answer).toMatchObject(receipt);
        }
        expect(senders).toEqual([id === "service" ? news : fromEmail ?? (id === "other" ? "sam@example.com" : own)]);
        expect(saveSentEmailObject).toHaveBeenCalledTimes(1);
        expect(saveSentEmailObject).toHaveBeenCalledWith(expect.objectContaining({
          routing: expect.objectContaining({
            connectorId: id,
            userId: person,
            ...("senderIdentityId" in call ? { senderIdentityId: call.senderIdentityId } : {}),
          }),
        }));
      });
    }
  }
}

describe("sends on main and here", () => {
  sends([
    ["nothing named, mailbox registered first", [mailbox(), service()], {}, ["box", undefined, person]],
    ["nothing named, service registered first", [service(), mailbox()], {}, ["service", undefined, person]],
    ["nothing named, switched-off service with a stored key registered before a connected mailbox", [service("off"), mailbox()], {}, ["service", undefined, person]],
    ["nothing named, Ada’s mailbox registered before Sam’s", [mailbox(), other], {}, ["box", undefined, person]],
    ["nothing named, Sam’s mailbox registered before Ada’s", [other, mailbox()], {}, ["other", undefined, person]],
    ["nothing named, mailbox hides its account address", [mailbox("hidden")], {}, ["box", undefined, person]],
    ["nothing named, first mailbox status cannot be read", [mailbox("unreadable"), service()], {}, ["box", undefined, person]],
    ["nothing named, only a service is registered", [service()], {}, ["service", undefined, person]],
    ["nothing named, only a switched-off service with a stored key is registered", [service("off")], {}, ["service", undefined, person]],
    ["named service takes precedence over the mailbox identity", [mailbox(), service()], { ...named, senderIdentityId: "box-id" }, ["service", undefined, person], { identity: "box" }],
    ["named service is the only provider", [service()], named, ["service", undefined, person]],
    ["service named, mailbox registered first", [mailbox(), service()], named, ["service", undefined, person]],
    ["service named, first mailbox is disconnected", [mailbox("off"), service()], named, ["service", undefined, person]],
    ["service named, first mailbox status cannot be read", [mailbox("unreadable"), service()], named, ["service", undefined, person]],
    ["named service is switched off with a stored key", [mailbox(), service("off")], named, ["service", undefined, person]],
    ["mailbox named, service registered first", [service(), mailbox()], { connectorId: "box" }, ["box", undefined, person]],
    ["named mailbox hides its account address", [service(), mailbox("hidden")], { connectorId: "box" }, ["box", undefined, person]],
    ["nothing named, saved identity selects the service", [mailbox(), service()], {}, ["service", undefined, person], { identity: "service" }],
    ["service identity named, saved identity selects the mailbox", [mailbox(), service()], { senderIdentityId: "news-id" }, ["service", undefined, person], { identity: "box" }],
    ["blank sender address, only a service is registered", [service()], { fromEmail: " " }, ["service", undefined, person]],
    ["item and revision named without a sender", [mailbox()], { artifactId: "a", representationRevisionId: "r" }, ["box", undefined, person]],
    ["service named without an organization", [mailbox(), service()], named, ["service", undefined, person], { noOrg: true }],
    ["mailbox address named, mailbox registered first", [mailbox(), service()], { fromEmail: own }, ["box", own, person]],
    ["address and sender identity both name the mailbox", [mailbox(), service()], { fromEmail: own, senderIdentityId: "box-id" }, ["box", own, person]],
    ["mailbox address named with an ASCII domain", [mailbox("connected", ascii), service()], { fromEmail: ascii }, ["box", ascii, person]],
    ["mailbox address named with a Unicode domain", [mailbox("connected", unicode), service()], { fromEmail: unicode }, ["box", unicode, person]],
  ]);
});

describe("refused on main, sends here", () => {
  sends([
    ["nothing named, disconnected mailbox registered before a connected service", [mailbox("off"), service()], {}, ["service", undefined, person]],
    ["nothing named, disconnected mailbox registered before a switched-off service with a stored key", [mailbox("off"), service("off")], {}, ["service", undefined, person]],
    ["service address named, only the service is registered", [service()], { fromEmail: news }, ["service", news, person]],
    ["mailbox address named, service registered first", [service(), mailbox()], { fromEmail: own }, ["box", own, person]],
  ]);
});

describe("nothing leaves on main and here", () => {
  for (const road of ["register", "module"] as const) {
    for (const [name, providers, call, reason, host] of [
      ["named service has no API key", [mailbox(), service("no key")], named, "is not configured (no API key)"],
      ["nothing named, service without an API key registered before a connected mailbox", [service("no key"), mailbox()], {}, "is not configured (no API key)"],
      ["nothing named, both mailboxes are disconnected", [mailbox("off"), provider("other", "sam@example.com", "off", true)], {}, "No sender account is connected."],
      ["named provider is not registered", [mailbox()], { connectorId: "absent" }, "absent"],
      ["nothing named, sender identity lookup fails", [mailbox()], {}, "lookup failed", { identity: new Error("lookup failed") }],
    ] as const) {
      it(road + " " + name, async () => {
        await expect(handlers([...providers], host)[road]({ ...mail, ...call })).rejects.toThrow(reason);
        expect(deliveries).toEqual([]);
        expect(saveSentEmailObject).not.toHaveBeenCalled();
      });
    }
  }
});
