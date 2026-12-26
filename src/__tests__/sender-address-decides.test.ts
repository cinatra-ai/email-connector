import { beforeEach, describe, expect, it, vi } from "vitest";

// `register.ts`, `mcp/module.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));

import type { EmailConnector, EmailSystemMessage } from "../contract";
import { registerEmailPrimitives } from "../mcp/module";
import { register } from "../register";

// cinatra#7121: the owner of the sender address sends a mail. Each case goes
// through `email_send` as registered, on both registration roads, and with the
// providers registered in both orders. The providers behave like the real two
// kinds: a person's mailbox and a sending service with one configured address.

const MAILBOX = "@example/mailbox";
const OTHER_MAILBOX = "@example/other-mailbox";
const SERVICE = "@example/service";

type Provider = { packageName: string; impl: EmailConnector };
type Setup = {
  status?: "connected" | "not_connected" | "fails";
  aliases?: string[] | "fails";
  /** Whether it sends from the address a mail names. */
  customFrom?: boolean;
  /** The account's address is its own, but its state does not state it. */
  hidesAccount?: boolean;
  /** What a call of the provider answers, as it is, in place of a good answer. */
  answers?: { status?: () => unknown; list?: () => unknown; receipt?: () => unknown };
  /** Parts of the definition, as they are. */
  definition?: Record<string, unknown>;
};

/** What left: the provider's package, the address the mail really carries, and
 *  the person whose account sent. */
const sent = vi.fn((_packageName: string, _from: string, _userId: string | undefined) => undefined);

/** Each question a provider was asked before the mail left. */
const read = vi.fn((_packageName: string, _what: "state" | "addresses") => undefined);

function provider(
  packageName: string,
  connectionScope: "user" | "instance",
  accountEmail: string,
  setup: Setup = {},
): Provider {
  const { status = "connected", aliases = [], hidesAccount = false, answers = {}, definition = {} } = setup;
  const supportsCustomFrom = "customFrom" in setup ? setup.customFrom : connectionScope === "user";
  const name = packageName.slice("@example/".length);
  return {
    packageName,
    impl: {
      definition: {
        connectorId: name,
        name,
        slug: name,
        description: "",
        settingsHref: "",
        connectionScope,
        ...(supportsCustomFrom === undefined ? {} : { supportsCustomFrom }),
        ...definition,
      },
      getStatus: async () => {
        read(packageName, "state");
        if (answers.status) return answers.status() as never;
        if (status === "fails") throw new Error("the store is down");
        return { status, accountEmail: hidesAccount ? undefined : accountEmail };
      },
      listFromAddresses: async () => {
        read(packageName, "addresses");
        if (answers.list) return answers.list() as never;
        if (aliases === "fails") throw new Error("the list is down");
        return aliases.map((email) => ({ email }));
      },
      findReply: async () => null,
      send: async (message: EmailSystemMessage, options?: { userId?: string }) => {
        // Without custom senders it sends from its own address, whatever the mail names.
        sent(packageName, (supportsCustomFrom === true && message.fromEmail) || accountEmail, options?.userId);
        if (answers.receipt) return answers.receipt() as never;
        return { providerId: name, internetMessageId: "<m-1@example.com>", providerMessageId: "m-1", providerThreadId: "t-1", sentAt: "2026-12-25T10:00:00.000Z" };
      },
    },
  };
}

const mailbox = (setup: Setup = {}) => provider(MAILBOX, "user", "ada@example.com", { aliases: ["sales@example.com"], ...setup });
const service = (address = "news@example.com", setup?: Setup) => provider(SERVICE, "instance", address, setup);

type Handler = (input: unknown) => Promise<unknown>;
type Host = {
  providers: Provider[];
  resolveConnectorId?: (input: unknown) => Promise<string | null>;
  person?: { userId?: string; organizationId?: string };
};

const recorded = vi.fn(async (_input: { msg: EmailSystemMessage; receipt: unknown; routing: Record<string, unknown> }) => undefined);

/** `email_send` on both registration roads of one host. */
function emailSend({
  providers,
  resolveConnectorId = async () => null,
  person = { userId: "u-1", organizationId: "o-1" },
}: Host): Record<"module" | "register(ctx)", Handler> {
  const tools = new Map<string, Handler>();
  const routing = {
    applyDevModeOverride: (message: EmailSystemMessage) => message,
    saveSentEmailObject: recorded,
    resolveConnectorId,
  };
  register({
    capabilities: {
      resolveProviders: (capability: string) =>
        capability === "@cinatra-ai/host:email-routing"
          ? [{ packageName: "@example/host", impl: routing }]
          : capability === "email-send"
            ? providers
            : [],
      registerProvider: vi.fn(),
    },
    mcp: { registerTool: (tool: { name: string; handler: Handler }) => void tools.set(tool.name, tool.handler) },
    authSession: { getActor: async () => person },
  } as never);
  let ofModule: Handler | undefined;
  registerEmailPrimitives(
    { registerTool: (_name: string, _config: unknown, handler: Handler) => void (ofModule = handler) },
    async () => ({ userId: person.userId, orgId: person.organizationId }),
  );
  return { module: ofModule!, "register(ctx)": tools.get("email_send")! };
}

const MAIL = { to: "bob@example.net", subject: "Hello", textBody: "Body" };
const RUN_ITEM = { artifactId: "a-1", representationRevisionId: "r-1" };

/** Runs `check` for both roads and both registration orders. */
function each(providers: () => Provider[], check: (send: Handler) => Promise<void>, host: Omit<Host, "providers"> = {}) {
  for (const road of ["module", "register(ctx)"] as const) {
    for (const order of ["first", "last"] as const) {
      it(`${road}, ${providers()[0]?.packageName} registered ${order}`, async () => {
        const list = providers();
        await check(emailSend({ ...host, providers: order === "first" ? list : list.reverse() })[road]);
      });
    }
  }
}

/** The mail left once: by this provider, really from this address, and the record says the same. */
function expectSent(by: string, address: string): void {
  expect(sent.mock.calls).toEqual([[by, address, "u-1"]]);
  expect(recorded.mock.calls.map(([{ msg, routing }]) => [routing.providerPackageName, msg.fromEmail])).toEqual([
    [by, address],
  ]);
}
const sends =
  (from: string, by: string, call: Record<string, unknown> = {}, address = from, notRead?: string[]) =>
  async (send: Handler) => {
    const result = (await send({ ...MAIL, fromEmail: from, ...call })) as Record<string, unknown>;
    expectSent(by, address);
    expect(result.structuredContent ?? result).toStrictEqual({
      sent: true,
      providerId: by.slice("@example/".length),
      providerMessageId: "m-1",
      providerThreadId: "t-1",
      internetMessageId: "<m-1@example.com>",
      sentAt: "2026-12-25T10:00:00.000Z",
      ...(notRead ? { notRead } : {}),
    });
  };
const refuses = (from: string, reason: string, call: Record<string, unknown> = {}) => async (send: Handler) => {
  await expect(send({ ...MAIL, fromEmail: from, ...call })).rejects.toThrow(reason);
  expect(sent).not.toHaveBeenCalled();
  expect(recorded).not.toHaveBeenCalled();
};

beforeEach(() => {
  sent.mockClear();
  recorded.mockClear();
  read.mockClear();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

describe("the owner of the sender address sends", () => {
  const both = () => [mailbox(), service()];

  describe("the mailbox's own address, as an agent run names it", () => {
    each(both, sends("ada@example.com", MAILBOX, RUN_ITEM));
  });
  describe("another address of the mailbox, in other letters", () => {
    each(both, sends(" Sales@Example.com ", MAILBOX, {}, "sales@example.com"));
  });
  const unicode = "ada@bücher.example";
  const ascii = "ada@xn--bcher-kva.example";
  describe("a domain the platform leaves as it is matches by case", () => {
    const stated = "Ada@xn--a.example";
    each(() => [provider(MAILBOX, "user", stated)], sends("ada@XN--A.example", MAILBOX, {}, stated));
  });
  describe("a middle dot in the local part", () => {
    each(() => [mailbox({ aliases: ["L·l@example.com"] })], sends("l·l@example.com", MAILBOX, {}, "L·l@example.com"));
  });
  const dotted = "ada@l·l.example";
  const encoded = "ada@xn--ll-0ea.example";
  for (const [stated, requested] of [[unicode, ascii], [ascii, unicode], [dotted, encoded], [encoded, dotted]]) {
    for (const source of ["account", "list"]) {
      const box = () => source === "account" ? provider(MAILBOX, "user", stated) : mailbox({ aliases: [stated] });
      describe(`${source} states ${stated}, caller names ${requested}`, () => {
        each(() => [box()], sends(requested, MAILBOX, {}, stated));
      });
      describe(`${source} states ${stated}, service and caller name ${requested}`, () => {
        each(() => [box(), service(requested)], sends(requested, MAILBOX, {}, stated));
      });
      describe(`${source} states ${stated}, another mailbox states ${requested}`, () => {
        each(
          () => [box(), provider(OTHER_MAILBOX, "user", requested)],
          refuses(requested, `mailbox and other-mailbox each send from ${requested}`),
        );
      });
    }
  }
  describe("the address of the sending service, as an agent run names it", () => {
    each(both, sends("news@example.com", SERVICE, RUN_ITEM));
  });
  describe("an address nobody owns", () => {
    each(both, refuses("nobody@example.com", "sends from nobody@example.com"));
  });
  describe("one address with two owners: the mailbox, where the answers arrive", () => {
    each(() => [mailbox(), service("sales@example.com")], sends("sales@example.com", MAILBOX));
  });
  describe("one address with two mailboxes: neither", () => {
    each(
      () => [mailbox(), provider(OTHER_MAILBOX, "user", "sales@example.com")],
      refuses("sales@example.com", "mailbox and other-mailbox each send from sales@example.com"),
    );
  });
  describe("a mailbox that is not connected owns nothing", () => {
    each(
      () => [mailbox({ status: "not_connected" }), service()],
      refuses("ada@example.com", "ada@example.com belongs to mailbox, which is not connected"),
    );
  });
  describe("a mailbox that cannot be read is named when nobody else is known to own the address", () => {
    each(() => [mailbox({ status: "fails" }), service()], refuses("ada@example.com", "mailbox could not be read"));
  });
  describe("a known owner sends beside a provider that cannot be read, and the result names that one", () => {
    each(
      () => [mailbox(), provider(OTHER_MAILBOX, "user", "x@example.com", { status: "fails" }), service("s@example.com", { status: "fails" })],
      sends("ada@example.com", MAILBOX, RUN_ITEM, "ada@example.com", ["other-mailbox", "service"]),
    );
  });
  describe("two known owners stay two, also beside a provider that cannot be read", () => {
    each(
      () => [mailbox(), provider(OTHER_MAILBOX, "user", "ada@example.com"), service("s@example.com", { status: "fails" })],
      refuses("ada@example.com", "mailbox and other-mailbox each send from ada@example.com"),
    );
  });
});

// One provider, every combination of what can be known about it. Its account's
// address is OWN, the address it lists is ALIAS.
//   owns      it is known to send from the address
//   may own   it could not be read far enough to say
//   no        it does not
//   off       it is known to be disconnected and owns nothing
describe("what is known about a provider decides", () => {
  const OWN = "own@example.com";
  const ALIAS = "alias@example.com";
  type Relation = "owns" | "may own" | "no" | "off, known" | "off";
  type Row = {
    status: readonly ("connected" | "not_connected" | "fails")[];
    account: readonly ("known" | "hidden")[];
    aliases: readonly ("listed" | "fails")[];
    customFrom: readonly (boolean | undefined)[];
    own: Relation;
    alias: Relation;
  };
  const ANY = {
    account: ["known", "hidden"],
    aliases: ["listed", "fails"],
    customFrom: [true, false, undefined],
  } as const;
  const FIXED = [false, undefined] as const;
  const [ON, OFF, FAILS] = [["connected"], ["not_connected"], ["fails"]] as const;
  const [KNOWN, HIDDEN, LISTED, UNLISTED, CUSTOM] = [["known"], ["hidden"], ["listed"], ["fails"], [true]] as const;

  const TABLE: Row[] = [
    { ...ANY, status: FAILS, own: "may own", alias: "may own" },
    { status: OFF, account: KNOWN, aliases: LISTED, customFrom: CUSTOM, own: "off, known", alias: "off, known" },
    { status: OFF, account: KNOWN, aliases: UNLISTED, customFrom: CUSTOM, own: "off, known", alias: "off" },
    { status: OFF, account: KNOWN, aliases: ANY.aliases, customFrom: FIXED, own: "off, known", alias: "off" },
    { status: OFF, account: HIDDEN, aliases: LISTED, customFrom: CUSTOM, own: "off", alias: "off, known" },
    { status: OFF, account: HIDDEN, aliases: UNLISTED, customFrom: CUSTOM, own: "off", alias: "off" },
    { status: OFF, account: HIDDEN, aliases: ANY.aliases, customFrom: FIXED, own: "off", alias: "off" },
    { status: ON, account: KNOWN, aliases: LISTED, customFrom: CUSTOM, own: "owns", alias: "owns" },
    { status: ON, account: KNOWN, aliases: UNLISTED, customFrom: CUSTOM, own: "owns", alias: "may own" },
    { status: ON, account: KNOWN, aliases: ANY.aliases, customFrom: FIXED, own: "owns", alias: "no" },
    { status: ON, account: HIDDEN, aliases: LISTED, customFrom: CUSTOM, own: "no", alias: "owns" },
    { status: ON, account: HIDDEN, aliases: UNLISTED, customFrom: CUSTOM, own: "may own", alias: "may own" },
    { status: ON, account: HIDDEN, aliases: ANY.aliases, customFrom: FIXED, own: "no", alias: "no" },
  ];

  const ASKED = "@example/asked";
  const PEER = "@example/peer";
  const NEXT = "@example/next";

  /** Asks on both roads and in both orders. */
  async function ask(providers: Provider[], check: (send: Handler) => Promise<void>) {
    for (const list of [providers, [...providers].reverse()]) {
      const roads = emailSend({ providers: list });
      for (const send of [roads.module, roads["register(ctx)"]]) {
        sent.mockClear();
        recorded.mockClear();
        await check(send);
      }
    }
  }

  const seen = new Set<string>();
  for (const row of TABLE)
    for (const status of row.status)
      for (const account of row.account)
        for (const aliases of row.aliases)
          for (const customFrom of row.customFrom)
            for (const kind of ["user", "instance"] as const) {
              const name = `${kind}: state ${status}, account ${account}, aliases ${aliases}, customFrom ${customFrom}`;
              seen.add(name);
              const asked = provider(ASKED, kind, OWN, {
                status,
                hidesAccount: account === "hidden",
                aliases: aliases === "listed" ? [ALIAS] : "fails",
                customFrom,
              });
              const otherKind = kind === "user" ? "instance" : "user";

              it(name, async () => {
                for (const [from, relation] of [[OWN, row.own], [ALIAS, row.alias]] as const) {
                  const alone = {
                    owns: sends(from, ASKED),
                    "may own": refuses(from, "asked could not be read"),
                    no: refuses(from, `sends from ${from}`),
                    "off, known": refuses(from, `${from} belongs to asked, which is not connected`),
                    off: refuses(from, `you can use sends from ${from}`),
                  }[relation];
                  await ask([asked], alone);

                  // Beside another owner of the same kind.
                  const besidePeer = {
                    owns: refuses(from, `asked and peer each send from ${from}`),
                    "may own": sends(from, PEER, {}, from, ["asked"]),
                    no: sends(from, PEER),
                    "off, known": sends(from, PEER),
                    off: sends(from, PEER),
                  }[relation];
                  await ask([asked, provider(PEER, kind, from)], besidePeer);

                  // Beside an owner of the other kind: the mailbox comes first.
                  const besideNext =
                    kind === "user" && relation === "owns"
                      ? alone
                      : sends(from, NEXT, {}, from, relation === "may own" ? ["asked"] : undefined);
                  await ask([asked, provider(NEXT, otherKind, from)], besideNext);
                }
              });
            }

  it("the table holds every combination once", () => {
    expect(seen.size).toBe(3 * 2 * 2 * 3 * 2);
    const rows = TABLE.map((r) => r.status.length * r.account.length * r.aliases.length * r.customFrom.length);
    expect(rows.reduce((sum, n) => sum + n)).toBe(3 * 2 * 2 * 3);
  });

  it("a call that names the provider and the address asks no other provider, so none is reported", async () => {
    const list = [provider(ASKED, "user", OWN, { aliases: "fails" }), provider(PEER, "user", ALIAS)];
    await ask(list, async (send) => {
      read.mockClear();
      await sends(ALIAS, PEER, { connectorId: " peer " })(send);
      expect(read.mock.calls).toEqual([[PEER, "state"], [PEER, "addresses"]]);
    });
  });
});

describe("a provider the call names has to own the address", () => {
  const both = () => [mailbox(), service("sales@example.com")];
  describe("an owner sends, also before the mailbox", () => {
    each(both, sends("sales@example.com", SERVICE, { connectorId: "service" }));
  });
  describe("another provider is refused", () => {
    each(both, refuses("ada@example.com", "service cannot send from ada@example.com", { connectorId: "service" }));
  });
  describe("an unknown provider is refused", () => {
    each(both, refuses("ada@example.com", '"gone" is not an email provider you can use', { connectorId: "gone" }));
  });
});

describe("a call or run that belongs to no person", () => {
  each(() => [mailbox()], refuses("ada@example.com", "belongs to no person"), { person: {} });
});

// Every value a provider answers with, good and bad. A value without its form is
// "could not be read"; whatever else is known about the provider stays known.
describe("each value a provider answers with", () => {
  const OWN = "own@example.com";
  const ALIAS = "alias@example.com";
  type Relation = "owns" | "may own" | "no" | "off";
  type Case = [value: string, setup: Setup, own: Relation, alias: Relation];
  const status = (answer: unknown): Setup => ({ aliases: [ALIAS], answers: { status: () => answer } });
  const account = (accountEmail: unknown) => status({ status: "connected", accountEmail });
  const list = (answer: unknown): Setup => ({ answers: { list: () => answer } });
  const NO_ADDRESSES = [
    "a..b@example.com", ".a@example.com", "a.@example.com", "a@example..com", "a@.example.com",
    "a@example.com.", "a@", "@example.com", "a@example", "a b@example.com", '"a"@example.com',
    "a@exam\nple.com", "a@example.com\r\n", "a@example.com/x", "a@example.com?x",
    "a@example.com#x", "a@example.com\\x", "a@ex%61mple.com", "a@example.com,x.com", "a@(x).com",
    "a@exam\tple.com", "a@exam ple.com", "a@[example].com", 'a@"example".com',
  ];
  const show = (value: unknown) => JSON.stringify(value) ?? "undefined";

  const CASES: Case[] = [
    // The state.
    ...[undefined, null, "connected", 5, [], {}, { status: null }, { status: 1 }, { status: "" }, { status: "Connected" }, { status: "constructor" }, { status: "odd", accountEmail: OWN }].map(
      (answer): Case => [`state ${show(answer)}`, status(answer), "may own", "may own"],
    ),
    ...["incomplete", "not_connected"].map(
      (state): Case => [`state ${state}`, status({ status: state, accountEmail: OWN }), "off", "off"],
    ),
    // The account's address.
    ...[undefined, null, "", "  "].map((email): Case => [`account ${show(email)}`, account(email), "no", "owns"]),
    ...[5, {}, [OWN], "Ada", `Ada <${OWN}>`, `${OWN}, x@example.com`, `${OWN}\nBcc: x@example.com`, `"${OWN}, x"@example.com`].map(
      (email): Case => [`account ${show(email)}`, account(email), "may own", "owns"],
    ),
    ["account in blanks", account(` ${OWN} `), "owns", "owns"],
    ["account in other letters", account("Own@Example.com"), "owns", "owns"],
    // The list of further addresses.
    ...[undefined, null, {}, "x", 5].map((answer): Case => [`list ${show(answer)}`, list(answer), "owns", "may own"]),
    ...[undefined, null, 5, ALIAS, {}, { email: null }, { email: "" }, { email: " " }, { email: 5 }, { email: "Ada" }, { email: `Ada <${ALIAS}>` }, ...NO_ADDRESSES.map((email) => ({ email }))].flatMap(
      (row): Case[] => [
        [`list with ${show(row)}`, list([row]), "owns", "may own"],
        [`list with ${show(row)} beside a good address`, list([row, { email: ALIAS }]), "owns", "owns"],
      ],
    ),
    ["an empty list", list([]), "owns", "no"],
    ["a list with each address twice", list([ALIAS, ALIAS.toUpperCase(), ` ${ALIAS} `, OWN.toUpperCase()].map((email) => ({ email }))), "owns", "owns"],
    ["a list with a name of the wrong type", list([{ email: ALIAS, displayName: 5 }]), "owns", "owns"],
    // The definition.
    ...[true, null, 5, "User"].map(
      (connectionScope): Case => [`scope ${show(connectionScope)}`, { aliases: [ALIAS], definition: { connectionScope } }, "owns", "owns"],
    ),
    ...[null, 1, "true"].map(
      (supportsCustomFrom): Case => [`custom sender ${show(supportsCustomFrom)}`, { aliases: [ALIAS], definition: { supportsCustomFrom } }, "owns", "no"],
    ),
  ];

  for (const [value, setup, own, alias] of CASES) {
    it(value, async () => {
      const asked = provider("@example/asked", "user", OWN, setup);
      const mailbox = asked.impl.definition.connectionScope === "user";
      const spelled = setup.answers?.status && value.includes("other letters") ? "Own@Example.com" : OWN;
      const { module: send } = emailSend({ providers: [asked, provider("@example/none", "user", "none@example.com")] });
      const clear = () => [sent, recorded, read].forEach((mock) => mock.mockClear());

      for (const [from, relation] of [[OWN, own], [ALIAS, alias]] as const) {
        clear();
        await {
          owns: sends(from, "@example/asked", {}, from === OWN ? spelled : ALIAS),
          "may own": refuses(from, `it is not known whether asked can send from ${from}. asked could not be read.`),
          no: refuses(from, `no mailbox or sending service you can use sends from ${from}.`),
          off: refuses(from, `${from} belongs to asked, which is not connected.`),
        }[relation](send);
      }

      // A known owner beside it is not stopped.
      if (alias !== "owns") {
        clear();
        const beside = emailSend({ providers: [asked, provider("@example/next", mailbox ? "instance" : "user", ALIAS)] }).module;
        await sends(ALIAS, "@example/next", {}, ALIAS, alias === "may own" ? ["asked"] : undefined)(beside);
      }
    });
  }

  it("a registration without an id, a name or a function is no provider", async () => {
    const good = provider("@example/asked", "user", OWN);
    const without = (part: object) => ({ ...good, impl: { ...good.impl, ...part } as EmailConnector });
    const bad = [undefined, null, 5, "", "  "].flatMap((value) => [
      without({ definition: { ...good.impl.definition, connectorId: value } }),
      without({ definition: { ...good.impl.definition, name: value } }),
      without({ definition: value }),
      without({ send: value }),
      without({ findReply: value }),
      without({ getStatus: value }),
      { ...good, impl: value as never },
    ]);
    await refuses(OWN, "no mailbox or sending service you can use sends from")(emailSend({ providers: bad }).module);
    await sends(OWN, "@example/asked")(emailSend({ providers: [...bad, good] }).module);
  });

  it("an address without its form is no sender, also when the mail names it", async () => {
    for (const email of NO_ADDRESSES) {
      for (const setup of [account(email), list([{ email }])]) {
        const roads = emailSend({ providers: [provider("@example/asked", "user", OWN, setup)] });
        for (const send of Object.values(roads)) {
          await refuses(email, "asked could not be read")(send);
          await refuses(email, "asked could not be read", { connectorId: "asked" })(send);
          await refuses("missing@example.com", "asked could not be read")(send);
        }
      }
    }
  });

  it("an address with a sign that addresses may hold is one", async () => {
    for (const email of ["r&d@example.com", "ada+news@mail.example.co.uk", "o'neil@example.com", "a_b-c@example.com", "j\u00f6rg@example.com"]) {
      const { module: send } = emailSend({ providers: [provider("@example/asked", "user", OWN, list([{ email }]))] });
      await sends(email, "@example/asked")(send);
      sent.mockClear();
      recorded.mockClear();
    }
  });

  for (const value of ["x", 5, {}, false, 0, "", null, undefined]) {
    const withList = () => {
      const asked = provider("@example/asked", "user", OWN);
      Object.assign(asked.impl, { listFromAddresses: value });
      return asked;
    };
    describe(`listFromAddresses is ${show(value)}`, () => {
      each(() => [withList()], async (send) => {
        await refuses(ALIAS, value === undefined ? "sends from" : "asked could not be read")(send);
        await sends(OWN, "@example/asked")(send);
      });
      each(
        () => [service(ALIAS), withList()],
        sends(ALIAS, SERVICE, {}, ALIAS, value === undefined ? undefined : ["asked"]),
      );
    });
  }

  it("an id in other letters is another id, and a blank one names nobody", async () => {
    const { module: send } = emailSend({ providers: [provider("@example/asked", "user", OWN)] });
    await refuses(OWN, '"Asked" is not an email provider you can use', { connectorId: "Asked" })(send);
    await sends(OWN, "@example/asked", { connectorId: "  " })(send);
  });

  const badMessage = Object.defineProperty(new Error(), "message", {
    get() { throw new Error("cannot read message"); },
  });
  for (const [label, failure] of [
    ["no prototype", Object.create(null)],
    ["throwing message", badMessage],
    ["symbol", Symbol("down")],
    ["throwing toString", { toString() { throw new Error("cannot stringify"); } }],
  ] as const) {
    for (const operation of ["status", "list"] as const) {
      describe(`${operation} rejects with ${label}`, () => {
        each(
          () => [mailbox({ answers: { [operation]: () => Promise.reject(failure) } }), service()],
          sends("news@example.com", SERVICE, {}, "news@example.com", ["mailbox"]),
        );
      });
    }
    describe(`writer rejects with ${label}`, () => {
      each(() => [mailbox()], async (send) => {
        recorded.mockRejectedValueOnce(failure);
        await sends("ada@example.com", MAILBOX)(send);
        await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith(
          expect.stringContaining("sent-email object write failed (send succeeded)"),
        ));
      });
    });
  }

  const fields = {
    providerId: "native", providerMessageId: "m", providerThreadId: "t",
    internetMessageId: "<m@example.com>", sentAt: "2001-01-01T00:00:00Z",
  };
  const keys = Object.keys(fields);
  for (const broken of [...keys.map((key) => [key]), keys, ["revoked"]]) {
    describe(`unreadable receipt fields: ${broken.join(", ")}`, () => {
      const reads = new Map<string, number>();
      function receipt() {
        reads.clear();
        if (broken.includes("revoked")) {
          // Revoke during promise resolution, after the async send looks up "then".
          const { proxy, revoke } = Proxy.revocable({ get then() { revoke(); return undefined; } }, {});
          return proxy;
        }
        const result = {};
        for (const [key, value] of Object.entries(fields)) {
          Object.defineProperty(result, key, {
            enumerable: true,
            get() {
              reads.set(key, (reads.get(key) ?? 0) + 1);
              if (broken.includes(key)) throw new Error(key);
              return value;
            },
          });
        }
        return result;
      }
      each(() => [mailbox({ answers: { receipt } })], async (send) => {
        for (const input of [MAIL, { ...MAIL, fromEmail: "ada@example.com" }]) {
          sent.mockClear();
          recorded.mockClear();
          const answer = await send(input) as Record<string, unknown>;
          const revoked = broken.includes("revoked");
          const expected = {
            providerId: "mailbox",
            sentAt: expect.stringMatching(/^2.*Z$/),
            ...Object.fromEntries(Object.entries(fields).filter(([key]) => !revoked && !broken.includes(key))),
          };
          expect(sent).toHaveBeenCalledTimes(1);
          expect(answer.structuredContent ?? answer).toStrictEqual({ sent: true, ...expected });
          expect(recorded.mock.calls.map(([record]) => record.receipt)).toStrictEqual(
            "providerMessageId" in expected ? [expected] : [],
          );
          if (!revoked) expect(keys.map((key) => reads.get(key))).toEqual(keys.map(() => 1));
        }
      });
    });
  }

  it("a mail that left is answered as sent, whatever the receipt says", async () => {
    const good = { providerMessageId: "m-1", providerThreadId: "t-1", internetMessageId: "<m-1@example.com>" };
    const at = { providerId: "asked", sentAt: "2026-12-25T10:00:00.000Z" };
    const CASES: [receipt: unknown, says: Record<string, unknown>][] = [
      [{ ...at, ...good }, { ...at, ...good }],
      [{ ...at, providerThreadId: "t-1" }, { ...at, providerThreadId: "t-1" }],
      [{ ...at, providerMessageId: "  " }, at],
      [{ ...at, ...good, providerMessageId: 5, providerThreadId: null, internetMessageId: " " }, at],
      ...[undefined, null, {}, [], "x", 5, { providerId: null, sentAt: 5 }].map(
        (receipt): [unknown, Record<string, unknown>] => [receipt, { providerId: "asked", sentAt: expect.stringMatching(/^2.*Z$/) }],
      ),
    ];
    for (const [receipt, says] of CASES) {
      for (const record of [async () => undefined, () => { throw new Error("no record"); }]) {
        const roads = emailSend({ providers: [provider("@example/asked", "user", OWN, { answers: { receipt: () => receipt } })] });
        for (const road of ["module", "register(ctx)"] as const) {
          for (const fromEmail of [OWN, undefined]) {
            recorded.mockReset().mockImplementation(record as never);
            sent.mockClear();
            vi.mocked(console.warn).mockClear();
            const answer = (await roads[road](fromEmail ? { ...MAIL, fromEmail } : MAIL)) as Record<string, unknown>;
            expect(sent).toHaveBeenCalledTimes(1);
            const result = road === "module" ? answer.structuredContent : answer;
            expect(result).toEqual({ sent: true, ...says });
            if (road === "module") {
              expect(answer.content).toEqual([{ type: "text", text: expect.any(String) }]);
              expect(JSON.parse((answer.content as { text: string }[])[0].text)).toEqual(result);
            }
            // The host keys a record by the message id: without one it would be another mail's.
            expect(recorded.mock.calls.map(([{ receipt: kept }]) => kept)).toEqual(says.providerMessageId ? [says] : []);
            if (!says.providerMessageId) {
              expect(console.warn).toHaveBeenCalledWith(
                "[email-connector] no record of a sent email: asked named no message id (send succeeded)",
              );
            }
          }
        }
      }
    }
    recorded.mockReset().mockImplementation(async () => undefined);
  });
});

// Every sentence a person can get when nothing was sent, in full.
describe("each message", () => {
  const down: Setup = { status: "fails" };
  const at = (packageName: string, setup?: Setup) => provider(packageName, "user", "ada@example.com", setup);
  const named = (packageName: string, connectorId: string) => at(packageName, { definition: { name: "Mail", connectorId } });
  const call = { fromEmail: "ada@example.com" };
  const MESSAGES: [Host, Record<string, unknown>, string][] = [
    [{ providers: [] }, {}, "No email was sent: you have no connected mailbox and no sending service you can use."],
    [{ providers: [at("@example/a")] }, { connectorId: "x" }, 'No email was sent: "x" is not an email provider you can use.'],
    [{ providers: [at("@example/a")] }, { ...call, connectorId: "x" }, 'No email was sent: "x" is not an email provider you can use.'],
    [{ providers: [at("@example/a")] }, { fromEmail: "x@example.com", connectorId: "a" }, "No email was sent: a cannot send from x@example.com."],
    [{ providers: [at("@example/a"), at("@example/b")] }, call, "No email was sent: a and b each send from ada@example.com. Name one of them."],
    [{ providers: [named("@example/a", "mail"), named("@example/b", "mail")] }, { ...call, connectorId: "mail" }, "No email was sent: Mail (@example/a) and Mail (@example/b) each send from ada@example.com. Disconnect all but one of them."],
    [{ providers: [at("@example/a", down)] }, call, "No email was sent: it is not known whether a can send from ada@example.com. a could not be read. Check that it is connected, then try again."],
    [{ providers: [at("@example/a", { status: "not_connected" })] }, call, "No email was sent: ada@example.com belongs to a, which is not connected. Connect it, then try again."],
    [{ providers: [at("@example/a", { status: "not_connected" }), at("@example/b", { status: "not_connected" })] }, call, "No email was sent: ada@example.com belongs to a and b, which are not connected. Connect one of them, then try again."],
    [{ providers: [] }, call, "No email was sent: no mailbox or sending service you can use sends from ada@example.com. Connect the mailbox of that address, or refresh its sending addresses."],
    [{ providers: [], person: {} }, call, "No email was sent: the call or run belongs to no person, so there is no mailbox to send from. Start it as a signed-in person."],
  ];
  for (const [host, asked, message] of MESSAGES) {
    it(message, async () => {
      const roads = emailSend(host);
      for (const send of [roads.module, roads["register(ctx)"]]) {
        await expect(send({ ...MAIL, ...asked })).rejects.toThrow(new Error(message));
      }
      expect(sent).not.toHaveBeenCalled();
    });
  }
});

describe("what routing reads", () => {
  it("omits a blank address from the provider message", async () => {
    const box = mailbox();
    const send = vi.spyOn(box.impl, "send");
    await emailSend({ providers: [box] }).module({ ...MAIL, fromEmail: " " });
    expect(send.mock.calls[0][0]).not.toHaveProperty("fromEmail");
  });

  it("uses the first matching id without asking the host or any provider", async () => {
    const resolveConnectorId = vi.fn(async () => "service");
    const duplicate = provider(OTHER_MAILBOX, "user", "other@example.com", { definition: { connectorId: "mailbox" } });
    const send = emailSend({ providers: [service(), mailbox(), duplicate], resolveConnectorId }).module;
    await send({ ...MAIL, connectorId: "mailbox", senderIdentityId: "id-1" });
    expect(resolveConnectorId).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(sent.mock.calls).toEqual([[MAILBOX, "ada@example.com", "u-1"]]);
  });

  it("asks the host for the identity and uses its answer without reading providers", async () => {
    const resolveConnectorId = vi.fn(async () => "service");
    const send = emailSend({ providers: [mailbox(), service()], resolveConnectorId }).module;
    await send({ ...MAIL, connectorId: " ", senderIdentityId: "id-1" });
    expect(resolveConnectorId.mock.calls).toEqual([[{ senderIdentityId: "id-1", userId: "u-1", orgId: "o-1" }]]);
    expect(read).not.toHaveBeenCalled();
    expect(sent.mock.calls).toEqual([[SERVICE, "news@example.com", "u-1"]]);
  });

  it("reads only states and stops at the first state other than not_connected", async () => {
    const next = provider(OTHER_MAILBOX, "user", "other@example.com", { answers: { status: () => ({ status: "incomplete" }) } });
    const send = emailSend({ providers: [mailbox({ status: "not_connected" }), next, service()] }).module;
    await send(MAIL);
    expect(read.mock.calls).toEqual([[MAILBOX, "state"], [OTHER_MAILBOX, "state"]]);
    expect(sent.mock.calls).toEqual([[OTHER_MAILBOX, "other@example.com", "u-1"]]);
  });

  it("does not ask for the identity when the address decides, and still records it", async () => {
    const resolveConnectorId = vi.fn(async () => "service");
    const send = emailSend({ providers: [service(), mailbox()], resolveConnectorId }).module;
    await sends("ada@example.com", MAILBOX, { senderIdentityId: "id-1" })(send);
    expect(resolveConnectorId).not.toHaveBeenCalled();
    expect(recorded.mock.calls[0][0].routing.senderIdentityId).toBe("id-1");
  });
});

describe("the record of a sent mail", () => {
  describe("keeps the identity and provider package without inventing an address", () => {
    each(
      () => [mailbox()],
      async (send) => {
        await send({ ...MAIL, fromEmail: "  ", senderIdentityId: "id-1" });
        expect(recorded).toHaveBeenCalledTimes(1);
        const [{ msg, routing }] = recorded.mock.calls[0];
        expect(msg).not.toHaveProperty("fromEmail");
        expect(routing).toEqual({ connectorId: "mailbox", providerPackageName: MAILBOX, senderIdentityId: "id-1", userId: "u-1", orgId: "o-1" });
      },
    );
  });
});
