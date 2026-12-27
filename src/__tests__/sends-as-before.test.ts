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
const attempts: [provider: string, rawFrom: string | undefined][] = [];
const read = vi.fn();
const saveSentEmailObject = vi.fn(async (_input: unknown) => undefined);

beforeEach(() => {
  deliveries.length = senders.length = attempts.length = 0;
  read.mockClear();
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
        read(id, "status");
        if (state === "unreadable") throw new Error("Cannot read state");
        return {
          status: off || state === "send only" ? "not_connected" : "connected",
          accountEmail: state === "hidden" ? undefined : account,
        };
      },
      async listFromAddresses() {
        read(id, "list");
        if (state === "list fails") throw new Error("Cannot read addresses");
        return [];
      },
      findReply: async () => null,
      async send(message: { fromEmail?: string }, options: { userId?: string }) {
        attempts.push([id, message.fromEmail]);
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

type Outcome = Delivery | string;

async function checkSender(
  providers: readonly Provider[], road: "register" | "module", fromEmail: string, former: Outcome, here: Outcome,
  expectedFrom?: string,
) {
  const first = providers[0].impl;
  // This model uses the first registered provider. Its simulated mailbox reads the first nonempty
  // bracket pair and accepts any address outside "account only". It cannot show what a real mailbox delivered.
  async function formerWay() {
    if (fromEmail.trim() && !first.definition.supportsCustomFrom) {
      throw new Error(
        `@cinatra-ai/email-connector: no email was sent: ${first.definition.name} cannot send from ${fromEmail}. ` +
        "Connect a mailbox that sends from that address.",
      );
    }
    return first.send({ fromEmail }, { userId: person });
  }

  async function check(call: Promise<unknown>, expected: Outcome) {
    const refusal = await call.then(() => undefined, (error: Error) => error.message);
    expect(refusal).toBe(typeof expected === "string" ? expected : undefined);
    expect(deliveries).toEqual(typeof expected === "string" ? [] : [expected]);
  }

  await check(formerWay(), former);
  deliveries.length = senders.length = attempts.length = 0;
  await check(handlers([...providers])[road]({ ...mail, fromEmail }), here);
  const providerId = typeof here === "string" ? first.definition.connectorId : here[0];
  expect(attempts).toEqual(expectedFrom === undefined ? [] : [[providerId, expectedFrom]]);
  if (typeof here === "string") expect(saveSentEmailObject).not.toHaveBeenCalled();
}

const ada: Delivery = ["box", own, person];
describe("sender forms in the model of the former way and here", () => {
  const a = mailbox("account only");
  const n = provider("news", news, "account only", true);
  const connected = [[a], [n], [a, n], [n, a]] as const;
  const caps: Delivery = ["box", "ADA@EXAMPLE.COM", person];
  const newsletter: Delivery = ["news", news, person];
  const refused = "Wrong account";
  for (const road of ["register", "module"] as const) {
    describe(road + " chooses the owner", () => {
      for (const [fromEmail, delivery] of [
        [own, ada],
        [" ada@example.com ", ada],
        ["<ada@example.com>", ada],
        ["Ada <ada@example.com>", ada],
        ["Ada < ADA@EXAMPLE.COM >", caps],
        ["Lovelace, Ada <ada@example.com>", ada],
        ['"Lovelace, Ada" <ada@example.com>', ada],
        ['"Ada \\"A\\" Lovelace" <ada@example.com>', ada],
        ['"Ada <ada@example.com>', ada],
      ] as const) {
        const address = delivery[1]!;
        // Mailboxes, former result, result here
        for (const [providers, former, here] of [
          [[a], delivery, delivery],
          [[n], refused, nobody(address)],
          [[a, n], delivery, delivery],
          [[n, a], refused, delivery],
        ] as const) {
          const order = providers.map(p => p.impl.definition.name).join(" then ");
          it(order + " " + JSON.stringify(fromEmail), async () => {
            await checkSender(providers, road, fromEmail, former, here, typeof here === "string" ? undefined : address);
          });
        }
      }
    });

    describe(road + " stays as before", () => {
      for (const [fromEmail, ...results] of [
        // Sender text                                                            Ada only  News only   Ada then News  News then Ada
        ["Sales, @Acme <ada@example.com>",                                        ada,      refused,    ada,           refused],
        ["news@example.com Ada <ada@example.com>",                                ada,      refused,    ada,           refused],
        ['"news@example.com" <ada@example.com>',                                  ada,      refused,    ada,           refused],
        ["news@example.com, Ada <ada@example.com>",                               ada,      refused,    ada,           refused],
        ["Acme, news@example.com <ada@example.com>",                              ada,      refused,    ada,           refused],
        ["Acme，news@example.com <ada@example.com>",                               ada,      refused,    ada,           refused],
        ["ada@example.com. <ada@example.com>",                                    ada,      refused,    ada,           refused],
        ["ada@example.com news@example.com <ada@example.com>",                    ada,      refused,    ada,           refused],
        ['"x y"@example.com Ada <ada@example.com>',                               ada,      refused,    ada,           refused],
        ["Sales@Acme <ada@example.com>",                                          ada,      refused,    ada,           refused],
        ["Ada <ada@example.com> (work)",                                          ada,      refused,    ada,           refused],
        ["Team: Ada <ada@example.com>;",                                          ada,      refused,    ada,           refused],
        ['"Ada <ada@example.com>"',                                               ada,      refused,    ada,           refused],
        ["Ada <ada@example.com>, News <news@example.com>",                        ada,      refused,    ada,           refused],
        ["Ada <ada@example.com>, news@example.com",                               ada,      refused,    ada,           refused],
        ["Ada <> <ada@example.com>",                                              ada,      refused,    ada,           refused],
        ['"Ada <>" <ada@example.com>',                                            ada,      refused,    ada,           refused],
        ["Ada <ada@example.com> <news@example.com>",                              ada,      refused,    ada,           refused],
        ['Ada <ada@example.com>, "Sales <news@example.com>" <news@example.com>',  ada,      refused,    ada,           refused],
        ["Ada <ada@example.com>,",                                                ada,      refused,    ada,           refused],
        ["<>, <news@example.com>",                                                refused,  newsletter, refused,       newsletter],
        ['"Sales <news@example.com>" <"ada smith"@example.com>',                  refused,  newsletter, refused,       newsletter],
        ['"Sales <news@example.com>" <"ada smith"@example.com>, <news@example.com>', refused, newsletter, refused,       newsletter],
        ['"Sales <news@example.com>" <ada@example.com>',                          refused,  newsletter, refused,       newsletter],
        ['"Sales <news@example.com>" <ada@example.com>, News <news@example.com>', refused,  newsletter, refused,       newsletter],
        ['news@example.com, "Sales <news@example.com>" <ada@example.com>',        refused,  newsletter, refused,       newsletter],
        ['<"ada smith"@example.com>, <news@example.com>',                         refused,  refused,    refused,       refused],
        ['"Sales <west>" <ada@example.com>',                                      refused,  refused,    refused,       refused],
        ["ada@example.com, news@example.com",                                     refused,  refused,    refused,       refused],
        ["ada@example.com news@example.com",                                      refused,  refused,    refused,       refused],
        ["ada@example.com; news@example.com",                                     refused,  refused,    refused,       refused],
        ["Ada ada@example.com",                                                   refused,  refused,    refused,       refused],
        ['"Ada" ada@example.com',                                                 refused,  refused,    refused,       refused],
        ["Ada",                                                                   refused,  refused,    refused,       refused],
        ["Ada <>",                                                                refused,  refused,    refused,       refused],
        ["Ada <ada@example.com",                                                  refused,  refused,    refused,       refused],
        ["Sales <west> <ada@example.com>",                                        refused,  refused,    refused,       refused],
        ["ada@example.com,",                                                      refused,  refused,    refused,       refused],
        ['"ada smith"@example.com',                                               refused,  refused,    refused,       refused],
      ] as const) {
        for (const [index, providers] of connected.entries()) {
          const order = providers.map(p => p.impl.definition.name).join(" then ");
          it(order + " " + JSON.stringify(fromEmail), async () => {
            const result = results[index];
            await checkSender(providers, road, fromEmail, result, result, fromEmail);
            expect(read).not.toHaveBeenCalled();
          });
        }

        it("service first " + JSON.stringify(fromEmail), async () => {
          const reason = `@cinatra-ai/email-connector: no email was sent: service cannot send from ${fromEmail}. ` +
            "Connect a mailbox that sends from that address.";
          await checkSender([service(), a, n], road, fromEmail, reason, reason);
          expect(read).not.toHaveBeenCalled();
        });
      }

      it("routes two mailboxes to the named provider", async () => {
        const fromEmail = "Ada <ada@example.com>, News <news@example.com>";
        await handlers([n, a])[road]({ ...mail, fromEmail, connectorId: "box" });
        expect(deliveries).toEqual([ada]);
        expect(attempts).toEqual([["box", fromEmail]]);
        expect(read).not.toHaveBeenCalled();
      });
    });
  }
});

describe("the model of the former way sends, refused here", () => {
  const unknown = (address: string) =>
    `No email was sent: it is not known whether box can send from ${address}. box could not be read. Check that it is connected, then try again.`;
  for (const [name, providers, former, refusal] of [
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
        await checkSender(providers, road, former[1]!, former, refusal);
      });
    }
  }
});
