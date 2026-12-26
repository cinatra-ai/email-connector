// Use only the two registration paths available on main.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { register } from "../register";
import { registerEmailPrimitives } from "../mcp/module";

vi.mock("server-only", () => ({}));

const person = "person-1";
const own = "ada@example.com";
const news = "news@example.com";
const mail = { to: "lee@example.com", subject: "Hello", textBody: "Body" };
type Delivery = readonly [provider: string, fromEmail: string | undefined, userId: string | undefined];
const deliveries: Delivery[] = [];
const senders: string[] = [];
const saveSentEmailObject = vi.fn(async (_input: unknown) => undefined);

beforeEach(() => {
  deliveries.length = senders.length = 0;
  saveSentEmailObject.mockClear();
});

type State = "account only" | "connected" | "hidden" | "unreadable" | "list fails" | "send only" | "off" | "no key";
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
          status: off || state === "send only" ? "not_connected" : "connected",
          accountEmail: state === "hidden" ? undefined : account,
        };
      },
      async listFromAddresses() {
        if (state === "list fails") throw new Error("Cannot read addresses");
        return [];
      },
      findReply: async () => null,
      async send(message: { fromEmail?: string }, options: { userId?: string }) {
        if (mailbox && off) throw new Error("No sender account is connected.");
        if (!mailbox && state === "no key") throw new Error(id + " is not configured (no API key)");
        // Main passes a literal blank through. It names no sender.
        let from = message.fromEmail?.trim() ? message.fromEmail : undefined;
        if (mailbox && from) {
          from = (/<([^>]+)>/.exec(from)?.[1] ?? from).trim();
          if (state === "account only" && from.toLowerCase() !== account.toLowerCase()) throw new Error("Wrong account");
        }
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
type Host = { identity?: string | Error; noOrg?: boolean; userId?: string | undefined };

function handlers(providers: Provider[], host: Host = {}) {
  const { identity, noOrg } = host;
  const userId = "userId" in host ? host.userId : person;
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
    authSession: { getActor: async () => ({ userId, organizationId: orgId }) },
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
  }, async () => ({ userId, orgId }));
  return handlers;
}

const noPerson = { userId: undefined };
const named = { connectorId: "service" };
const ascii = "ada@xn--bcher-kva.example";
const unicode = "ada@bücher.example";
type Row = [name: string, providers: Provider[], call: object, leaves: Delivery, host?: Host];
function sends(rows: Row[]) {
  for (const [name, providers, call, leaves, host] of rows) {
    for (const road of ["register", "module"] as const) {
      it(road + " " + name, async () => {
        const answer = await handlers(providers, host)[road]({ ...mail, ...call });
        expect(deliveries).toEqual([leaves]);
        const [id, fromEmail, userId] = leaves;
        const receipt = { providerId: id, providerMessageId: "m-1", sentAt: "2026-01-01T00:00:00Z" };
        if (road === "module") {
          const { structuredContent, content } = answer as { structuredContent: unknown; content: { text: string }[] };
          expect(structuredContent).toStrictEqual(receipt);
          expect(content).toEqual([{ type: "text", text: expect.any(String) }]);
          expect(JSON.parse(content[0].text)).toEqual(structuredContent);
        } else {
          expect(answer).toStrictEqual(receipt);
        }
        expect(senders).toEqual([id === "service" ? news : fromEmail ?? (id === "other" ? "sam@example.com" : own)]);
        expect(saveSentEmailObject).toHaveBeenCalledTimes(1);
        expect(saveSentEmailObject).toHaveBeenCalledWith(expect.objectContaining({
          routing: expect.objectContaining({
            connectorId: id,
            userId,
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
    ["address named without a person, mailbox first", [mailbox(), service()], { fromEmail: own }, ["box", own, undefined], noPerson],
    ["address named with a blank person ID, mailbox first", [mailbox(), service()], { fromEmail: own }, ["box", own, undefined], { userId: "   " }],
    ["address named without a person, mailbox state unreadable", [mailbox("unreadable"), service()], { fromEmail: own }, ["box", own, undefined], noPerson],
    ["address named without a person, mailbox hides its address", [mailbox("hidden"), service()], { fromEmail: own }, ["box", own, undefined], noPerson],
    ["mailbox address named, mailbox registered first", [mailbox(), service()], { fromEmail: own }, ["box", own, person]],
    ["address and sender identity both name the mailbox", [mailbox(), service()], { fromEmail: own, senderIdentityId: "box-id" }, ["box", own, person]],
    ["list cannot be read but the account's own address is named", [mailbox("list fails")], { fromEmail: own }, ["box", own, person]],
    ["mailbox address named with an ASCII domain", [mailbox("connected", ascii), service()], { fromEmail: ascii }, ["box", ascii, person]],
    ["mailbox address named with a Unicode domain", [mailbox("connected", unicode), service()], { fromEmail: unicode }, ["box", unicode, person]],
  ]);
});

describe("refused on main, sends here", () => {
  sends([
    ["service address named, only the service is registered", [service()], { fromEmail: news }, ["service", news, person]],
    ["mailbox address named, service registered first", [service(), mailbox()], { fromEmail: own }, ["box", own, person]],
  ]);
});

describe("nothing leaves on main and here", () => {
  for (const road of ["register", "module"] as const) {
    for (const [name, providers, call, reason, host] of [
      ["address named without a person, service first", [service(), mailbox()], { fromEmail: own },
        "service cannot send from ada@example.com. Connect a mailbox that sends from that address.", noPerson],
      ["service address named without a person, only service registered", [service()], { fromEmail: news },
        "service cannot send from news@example.com. Connect a mailbox that sends from that address.", noPerson],
      ["nothing named, disconnected mailbox registered before a connected service", [mailbox("off"), service()], {}, "No sender account is connected."],
      ["nothing named, disconnected mailbox registered before a switched-off service with a stored key", [mailbox("off"), service("off")], {}, "No sender account is connected."],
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

const nobody = (address: string) =>
  `No email was sent: no mailbox or sending service you can use sends from ${address}. Connect the mailbox of that address, or refresh its sending addresses.`;

async function checkSender(call: Promise<unknown>, main: Delivery | undefined, here: Delivery | string) {
  const result = await call.then(() => true, (error: Error) => error.message);
  if (result !== (typeof here === "string" ? here : true)) {
    expect(result).toBe(main ? true : "Wrong account");
    if (main) expect(deliveries).toEqual([main]);
    else expect(deliveries).toEqual([]);
    expect.fail("as on main");
  }
  if (typeof here === "string") {
    expect(deliveries).toEqual([]);
    expect(saveSentEmailObject).not.toHaveBeenCalled();
  } else expect(deliveries).toEqual([here]);
}

const ada: Delivery = ["box", own, person];
describe("sender forms", () => {
  const caps: Delivery = ["box", own.toUpperCase(), person];
  const refused = undefined;
  for (const [label, fromEmail, main, here] of [
    ["bare", own, ada, ada],
    ["padded", " ada@example.com ", ada, ada],
    ["name", "Ada <ada@example.com>", ada, ada],
    ["empty name", "<ada@example.com>", ada, ada],
    ["case", "Ada < ADA@EXAMPLE.COM >", caps, caps],
    ["comma", "Lovelace, Ada <ada@example.com>", ada, ada],
    ["handle", "Sales, @Acme <ada@example.com>", ada, ada],
    ["quoted handle", '"@Acme" <ada@example.com>', ada, ada],
    ["quoted comma", '"Lovelace, Ada" <ada@example.com>', ada, ada],
    ["escaped quotes", '"Ada \\"A\\" Lovelace" <ada@example.com>', ada, ada],
    ["nickname", 'Ada "A" Lovelace <ada@example.com>', ada, ada],
    ["quoted brackets", '"Sales <west>" <ada@example.com>', refused, ada],
    ["address in name", "news@example.com Ada <ada@example.com>", ada, refused],
    ["address before comma", "news@example.com, Ada <ada@example.com>", ada, refused],
    ["quoted address", '"news@example.com" <ada@example.com>', ada, refused],
    ["same address", "ada@example.com <ada@example.com>", ada, ada],
    ["same address with different case", "ADA@Example.com <ada@example.com>", ada, ada],
    ["same address in double quotes", '"ada@example.com" <ada@example.com>', ada, ada],
    ["same address in single quotes", "'ada@example.com' <ada@example.com>", ada, ada],
    ["same address in quoted brackets", '"Ada <ada@example.com>" <ada@example.com>', ada, ada],
    ["short domain", "Sales@Acme <ada@example.com>", ada, ada],
    ["quoted name with short domain", '"Sales"@Acme <ada@example.com>', ada, ada],
    ["short domain with trailing dot", "Sales@Acme. <ada@example.com>", ada, ada],
    ["same then different address", "ada@example.com news@example.com <ada@example.com>", ada, refused],
    ["quoted local part", '"x y"@example.com Ada <ada@example.com>', ada, refused],
    ["two names", "Ada <ada@example.com>, News <news@example.com>", ada, refused],
    ["comment", "Ada <ada@example.com> (work)", ada, refused],
    ["open quote", '"Ada <ada@example.com>', ada, refused],
    ["quoted mailbox", '"Sales <news@example.com>" <ada@example.com>', refused, refused],
    ["comma list", "ada@example.com, news@example.com", refused, refused],
    ["space list", "ada@example.com news@example.com", refused, refused],
    ["open bracket", "Ada <ada@example.com", refused, refused],
    ["empty brackets", "Ada <>", refused, refused],
    ["two pairs", "Sales <west> <ada@example.com>", refused, refused],
    ["name alone", "Ada", refused, refused],
    ["missing brackets", '"Ada" ada@example.com', refused, refused],
  ] as const) {
    for (const road of ["register", "module"] as const) {
      it(road + " " + label, async () => {
        const send = handlers([mailbox("account only")])[road];
        await checkSender(send({ ...mail, fromEmail }), main, here ?? nobody(fromEmail));
      });
    }
  }
});

describe("sends on main, refused here", () => {
  const unknown = (address: string) =>
    `No email was sent: it is not known whether box can send from ${address}. box could not be read. Check that it is connected, then try again.`;
  for (const [name, providers, main, refusal] of [
    ["mailbox state cannot be read", [mailbox("unreadable")], ada, unknown(own)],
    ["not connected but send works", [mailbox("send only")], ada,
      "No email was sent: ada@example.com belongs to box, which is not connected. Connect it, then try again."],
    ["list cannot be read for another address", [mailbox("list fails")], ["box", news, person], unknown(news)],
    ["account address neither stated nor listed", [mailbox("hidden")], ada, nobody(own)],
    ["added address missing from the list", [mailbox()], ["box", news, person], nobody(news)],
    ["domain spelled differently", [mailbox("connected", unicode)], ["box", ascii, person], nobody(ascii)],
    ["two mailboxes with the same address", [mailbox(), provider("other", own, "connected", true)], ada,
      "No email was sent: box and other each send from ada@example.com. Name one of them."],
  ] as const) {
    for (const road of ["register", "module"] as const) {
      it(road + " " + name, async () => {
        const send = handlers([...providers])[road];
        await checkSender(send({ ...mail, fromEmail: main[1] }), main, refusal);
      });
    }
  }
});
