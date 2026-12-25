import { beforeEach, describe, expect, it, vi } from "vitest";

// `register.ts`, `mcp/module.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));

import type { HostConnectorAccessService } from "@cinatra-ai/sdk-extensions";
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
const sent = vi.fn((_packageName: string, _from: string | undefined, _userId: string | undefined) => undefined);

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
        return { providerId: name, providerMessageId: "m-1", providerThreadId: "t-1", sentAt: "2026-12-25T10:00:00.000Z" };
      },
    },
  };
}

const mailbox = (setup: Setup = {}) => provider(MAILBOX, "user", "ada@example.com", { aliases: ["sales@example.com"], ...setup });
const service = (address = "news@example.com", setup?: Setup) => provider(SERVICE, "instance", address, setup);

type Handler = (input: unknown) => Promise<unknown>;
type Host = {
  providers: Provider[];
  mayUse?: HostConnectorAccessService["mayUseConnector"];
  person?: { userId?: string; organizationId?: string };
  offersAccessRule?: boolean;
};

const recorded = vi.fn(async (_input: { msg: EmailSystemMessage; receipt: unknown; routing: Record<string, unknown> }) => undefined);

/** `email_send` on both registration roads of one host. */
function emailSend({
  providers,
  mayUse = async () => ({ allowed: true }),
  person = { userId: "u-1", organizationId: "o-1" },
  offersAccessRule = true,
}: Host): Record<"module" | "register(ctx)", Handler> {
  const tools = new Map<string, Handler>();
  const routing = {
    applyDevModeOverride: (message: EmailSystemMessage) => message,
    saveSentEmailObject: recorded,
  };
  register({
    capabilities: {
      resolveProviders: (capability: string) =>
        capability === "@cinatra-ai/host:email-routing"
          ? [{ packageName: "@example/host", impl: routing }]
          : capability === "email-send"
            ? providers
            : capability === "@cinatra-ai/host:connector-access" && offersAccessRule
              ? [{ packageName: "@example/host", impl: { mayUseConnector: mayUse } }]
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
  (from: string | undefined, by: string, call: Record<string, unknown> = {}, address = from, notRead?: string[]) =>
  async (send: Handler) => {
    const result = (await send({ ...MAIL, ...(from === undefined ? {} : { fromEmail: from }), ...call })) as Record<string, unknown>;
    expectSent(by, address!);
    expect(((result.structuredContent ?? result) as { notRead?: string[] }).notRead).toEqual(notRead);
  };
const refuses = (from: string | undefined, reason: string, call: Record<string, unknown> = {}) => async (send: Handler) => {
  await expect(send({ ...MAIL, ...(from === undefined ? {} : { fromEmail: from }), ...call })).rejects.toThrow(reason);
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
    /** Without an address: what it sends from, or why it does not. */
    none: string;
  };
  const ANY = {
    account: ["known", "hidden"],
    aliases: ["listed", "fails"],
    customFrom: [true, false, undefined],
  } as const;
  const FIXED = [false, undefined] as const;
  const [ON, OFF, FAILS] = [["connected"], ["not_connected"], ["fails"]] as const;
  const [KNOWN, HIDDEN, LISTED, UNLISTED, CUSTOM] = [["known"], ["hidden"], ["listed"], ["fails"], [true]] as const;
  const UNREAD = "could not be read";
  const UNSAID = "does not say which address is its own";
  const OUT = "no connected mailbox and no sending service";

  const TABLE: Row[] = [
    { ...ANY, status: FAILS, own: "may own", alias: "may own", none: UNREAD },
    { status: OFF, account: KNOWN, aliases: LISTED, customFrom: CUSTOM, own: "off, known", alias: "off, known", none: OUT },
    { status: OFF, account: KNOWN, aliases: UNLISTED, customFrom: CUSTOM, own: "off, known", alias: "off", none: OUT },
    { status: OFF, account: KNOWN, aliases: ANY.aliases, customFrom: FIXED, own: "off, known", alias: "off", none: OUT },
    { status: OFF, account: HIDDEN, aliases: LISTED, customFrom: CUSTOM, own: "off", alias: "off, known", none: OUT },
    { status: OFF, account: HIDDEN, aliases: UNLISTED, customFrom: CUSTOM, own: "off", alias: "off", none: OUT },
    { status: OFF, account: HIDDEN, aliases: ANY.aliases, customFrom: FIXED, own: "off", alias: "off", none: OUT },
    { status: ON, account: KNOWN, aliases: LISTED, customFrom: CUSTOM, own: "owns", alias: "owns", none: OWN },
    { status: ON, account: KNOWN, aliases: UNLISTED, customFrom: CUSTOM, own: "owns", alias: "may own", none: OWN },
    { status: ON, account: KNOWN, aliases: ANY.aliases, customFrom: FIXED, own: "owns", alias: "no", none: OWN },
    { status: ON, account: HIDDEN, aliases: LISTED, customFrom: CUSTOM, own: "no", alias: "owns", none: UNSAID },
    { status: ON, account: HIDDEN, aliases: UNLISTED, customFrom: CUSTOM, own: "may own", alias: "may own", none: UNSAID },
    { status: ON, account: HIDDEN, aliases: ANY.aliases, customFrom: FIXED, own: "no", alias: "no", none: UNSAID },
  ];

  const ASKED = "@example/asked";
  const PEER = "@example/peer";
  const NEXT = "@example/next";

  /** Asks on both roads and in both orders. */
  async function ask(providers: Provider[], from: string | undefined, check: (send: Handler) => Promise<void>) {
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
                  await ask([asked], from, alone);

                  // Beside another owner of the same kind.
                  const besidePeer = {
                    owns: refuses(from, `asked and peer each send from ${from}`),
                    "may own": sends(from, PEER, {}, from, ["asked"]),
                    no: sends(from, PEER),
                    "off, known": sends(from, PEER),
                    off: sends(from, PEER),
                  }[relation];
                  await ask([asked, provider(PEER, kind, from)], from, besidePeer);

                  // Beside an owner of the other kind: the mailbox comes first.
                  const besideNext =
                    kind === "user" && relation === "owns"
                      ? alone
                      : sends(from, NEXT, {}, from, relation === "may own" ? ["asked"] : undefined);
                  await ask([asked, provider(NEXT, otherKind, from)], from, besideNext);
                }

                const { none } = row;
                await ask([asked], undefined, none === OWN ? sends(undefined, ASKED, {}, OWN) : refuses(undefined, none));
                await ask(
                  [asked, provider(NEXT, otherKind, "next@example.com")],
                  undefined,
                  none === OUT
                    ? sends(undefined, NEXT, {}, "next@example.com")
                    : refuses(
                        undefined,
                        none === UNREAD
                          ? "next can send, and it is not known whether asked can. Name the address"
                          : "asked and next can send. Name the address",
                      ),
                );
              });
            }

  it("the table holds every combination once", () => {
    expect(seen.size).toBe(3 * 2 * 2 * 3 * 2);
    const rows = TABLE.map((r) => r.status.length * r.account.length * r.aliases.length * r.customFrom.length);
    expect(rows.reduce((sum, n) => sum + n)).toBe(3 * 2 * 2 * 3);
  });

  it("a call that names the provider and the address asks no other provider, so none is reported", async () => {
    const list = [provider(ASKED, "user", OWN, { aliases: "fails" }), provider(PEER, "user", ALIAS)];
    await ask(list, ALIAS, async (send) => {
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

describe("a provider the call names, without an address, sends from its account's address", () => {
  const both = (setup?: Setup) => () => [mailbox(setup), service()];
  const call = { connectorId: "mailbox" };
  describe("beside another usable one, which is not asked", () => {
    each(both(), async (send) => {
      await sends(undefined, MAILBOX, call, "ada@example.com")(send);
      expect(new Set(read.mock.calls.map(([packageName]) => packageName))).toEqual(new Set([MAILBOX]));
    });
  });
  describe("the sending service beside a mailbox that cannot be read", () => {
    each(both({ status: "fails" }), sends(undefined, SERVICE, { connectorId: "service" }, "news@example.com"));
  });
  describe("not known: refused", () => {
    each(both({ hidesAccount: true }), refuses(undefined, "mailbox does not say which address is its own", call));
  });
  describe("not connected: refused", () => {
    each(both({ status: "not_connected" }), refuses(undefined, "mailbox is not connected. Connect it, then try again.", call));
  });
  describe("not readable: refused", () => {
    each(both({ status: "fails" }), refuses(undefined, "mailbox could not be read", call));
  });
  describe("unknown: refused", () => {
    each(both(), refuses(undefined, '"gone" is not an email provider you can use', { connectorId: "gone" }));
  });
  describe("the mail of an agent run still needs its address", () => {
    each(both(), refuses(undefined, "does not name the address to send from", { ...call, ...RUN_ITEM }));
  });
});

describe("a call without a sender address", () => {
  describe("one usable provider sends from its own address", () => {
    each(
      () => [mailbox({ status: "not_connected" }), service()],
      sends(undefined, SERVICE, {}, "news@example.com"),
    );
  });
  describe("two usable providers: the call is asked for the address", () => {
    each(() => [mailbox(), service()], refuses(undefined, "mailbox and service can send. Name the address"));
  });
  describe("a second provider that cannot be read counts", () => {
    each(() => [mailbox({ status: "fails" }), service()], refuses(undefined, "Name the address to send from"));
  });
  describe("no usable provider", () => {
    each(() => [], refuses(undefined, "you have no connected mailbox and no sending service you can use"));
  });
  describe("the mail of an agent run needs its address, also with one provider", () => {
    each(() => [mailbox()], refuses(undefined, "does not name the address to send from", RUN_ITEM));
    each(() => [mailbox()], refuses("  ", "does not name the address to send from"));
  });
});

describe("only providers the person may use take part", () => {
  const asked: unknown[] = [];
  const onlyMailbox: HostConnectorAccessService["mayUseConnector"] = async (input) => {
    asked.push(input);
    return input.packageName === MAILBOX
      ? { allowed: true }
      : { allowed: false, reason: "administrators_only", accessGivenBy: "organization_admin" };
  };
  describe("the address of a service that is not open to the person", () => {
    each(() => [mailbox(), service()], refuses("news@example.com", "you can use sends from news@example.com"), {
      mayUse: onlyMailbox,
    });
  });
  describe("a call without an address does not count it", () => {
    each(
      () => [mailbox(), service()],
      async (send) => {
        asked.length = 0;
        await sends(undefined, MAILBOX, {}, "ada@example.com")(send);
        expect(asked).toContainEqual({
          packageName: SERVICE,
          orgId: "o-1",
          subject: { kind: "person", userId: "u-1" },
        });
      },
      { mayUse: onlyMailbox },
    );
  });
  describe("an access rule that cannot be read", () => {
    each(() => [mailbox()], refuses("ada@example.com", "the access rule could not be read"), {
      mayUse: async () => {
        throw new Error("the access rule could not be read");
      },
    });
  });
  describe("an access answer that is no clear yes or no stops the call, also beside an owner", () => {
    for (const answer of [undefined, null, true, "yes", {}, { allowed: undefined }, { allowed: null }, { allowed: "false" }, { allowed: "true" }, { allowed: 1 }, { allowed: 0 }]) {
      describe(JSON.stringify(answer) ?? "undefined", () => {
        each(
          () => [mailbox(), service()],
          refuses("ada@example.com", "it could not be read whether you may use service"),
          { mayUse: async ({ packageName }) => (packageName === SERVICE ? answer : { allowed: true }) as never },
        );
      });
    }
  });
  describe("a provider the person may not use, named by the call", () => {
    for (const fromEmail of ["news@example.com", undefined]) {
      each(
        () => [mailbox(), service()],
        refuses(fromEmail, '"service" is not an email provider you can use', { connectorId: "service" }),
        { mayUse: onlyMailbox },
      );
    }
  });
  describe("a host without an access rule", () => {
    each(() => [mailbox()], refuses("ada@example.com", "does not say who may use one"), {
      offersAccessRule: false,
    });
  });
  describe("a call or run that belongs to no person", () => {
    each(() => [mailbox()], refuses("ada@example.com", "belongs to no person"), { person: {} });
  });
  describe("a call that belongs to no organization", () => {
    each(() => [mailbox()], refuses("ada@example.com", "belongs to no organization"), { person: { userId: "u-1" } });
  });
});

// Every value a provider answers with, good and bad. A value without its form is
// "could not be read"; whatever else is known about the provider stays known.
describe("each value a provider answers with", () => {
  const OWN = "own@example.com";
  const ALIAS = "alias@example.com";
  type Relation = "owns" | "may own" | "no" | "off";
  type Case = [value: string, setup: Setup, own: Relation, alias: Relation, without: string];
  const status = (answer: unknown): Setup => ({ aliases: [ALIAS], answers: { status: () => answer } });
  const account = (accountEmail: unknown) => status({ status: "connected", accountEmail });
  const list = (answer: unknown): Setup => ({ answers: { list: () => answer } });
  // Two dots in a row, a dot at an end of either part, an empty label.
  const NO_ADDRESSES = ["a..b@example.com", ".a@example.com", "a.@example.com", "a@example..com", "a@.example.com", "a@example.com.", "a@", "@example.com"];
  const show = (value: unknown) => JSON.stringify(value) ?? "undefined";
  const UNSAID = "asked does not say which address is its own. Name the address to send from.";
  const UNREAD = "asked could not be read. Check that it is connected, then try again.";
  const OUT = "you have no connected mailbox and no sending service you can use.";

  const CASES: Case[] = [
    // The state.
    ...[undefined, null, "connected", 5, [], {}, { status: null }, { status: 1 }, { status: "" }, { status: "Connected" }, { status: "constructor" }, { status: "odd", accountEmail: OWN }].map(
      (answer): Case => [`state ${show(answer)}`, status(answer), "may own", "may own", UNREAD],
    ),
    ...["incomplete", "not_connected"].map(
      (state): Case => [`state ${state}`, status({ status: state, accountEmail: OWN }), "off", "off", OUT],
    ),
    // The account's address.
    ...[undefined, null, "", "  "].map((email): Case => [`account ${show(email)}`, account(email), "no", "owns", UNSAID]),
    ...[5, {}, [OWN], "Ada", `Ada <${OWN}>`, `${OWN}, x@example.com`, `${OWN}\nBcc: x@example.com`, `"${OWN}, x"@example.com`].map(
      (email): Case => [`account ${show(email)}`, account(email), "may own", "owns", UNSAID],
    ),
    ["account in blanks", account(` ${OWN} `), "owns", "owns", OWN],
    ["account in other letters", account("Own@Example.com"), "owns", "owns", "Own@Example.com"],
    // The list of further addresses.
    ...[undefined, null, {}, "x", 5].map((answer): Case => [`list ${show(answer)}`, list(answer), "owns", "may own", OWN]),
    ...[undefined, null, 5, ALIAS, {}, { email: null }, { email: "" }, { email: " " }, { email: 5 }, { email: "Ada" }, { email: `Ada <${ALIAS}>` }, ...NO_ADDRESSES.map((email) => ({ email }))].flatMap(
      (row): Case[] => [
        [`list with ${show(row)}`, list([row]), "owns", "may own", OWN],
        [`list with ${show(row)} beside a good address`, list([row, { email: ALIAS }]), "owns", "owns", OWN],
      ],
    ),
    ["an empty list", list([]), "owns", "no", OWN],
    ["a list with each address twice", list([ALIAS, ALIAS.toUpperCase(), ` ${ALIAS} `, OWN.toUpperCase()].map((email) => ({ email }))), "owns", "owns", OWN],
    ["a list with a name of the wrong type", list([{ email: ALIAS, displayName: 5 }]), "owns", "owns", OWN],
    // The definition.
    ...[true, null, 5, "User"].map(
      (connectionScope): Case => [`scope ${show(connectionScope)}`, { aliases: [ALIAS], definition: { connectionScope } }, "owns", "owns", OWN],
    ),
    ...[null, 1, "true"].map(
      (supportsCustomFrom): Case => [`custom sender ${show(supportsCustomFrom)}`, { aliases: [ALIAS], definition: { supportsCustomFrom } }, "owns", "no", OWN],
    ),
  ];

  for (const [value, setup, own, alias, without] of CASES) {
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

      clear();
      const alone = emailSend({ providers: [asked] }).module;
      await (without.includes(" ") ? refuses(undefined, without) : sends(undefined, "@example/asked", {}, without))(alone);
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
        const { module: send } = emailSend({ providers: [provider("@example/asked", "user", OWN, setup)] });
        await refuses(email, "asked could not be read")(send);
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

  it("a list that is no function cannot be read, and a missing one is none", async () => {
    for (const [value, reason] of [["x", "asked could not be read"], [5, "asked could not be read"], [null, "sends from"], [undefined, "sends from"]] as const) {
      const asked = provider("@example/asked", "user", OWN);
      Object.assign(asked.impl, { listFromAddresses: value });
      const { module: send } = emailSend({ providers: [asked] });
      await refuses(ALIAS, reason)(send);
      await sends(OWN, "@example/asked")(send);
      sent.mockClear();
      recorded.mockClear();
    }
  });

  it("an id in other letters is another id, and a blank one names nobody", async () => {
    const { module: send } = emailSend({ providers: [provider("@example/asked", "user", OWN)] });
    await refuses(OWN, '"Asked" is not an email provider you can use', { connectorId: "Asked" })(send);
    await sends(OWN, "@example/asked", { connectorId: "  " })(send);
  });

  it("a mail that left is answered as sent, whatever the receipt says", async () => {
    const good = { providerMessageId: "m-1", providerThreadId: "t-1", internetMessageId: "<m-1@example.com>" };
    const at = { providerId: "asked", sentAt: "2026-12-25T10:00:00.000Z" };
    const CASES: [receipt: unknown, says: Record<string, unknown>][] = [
      [{ ...at, ...good }, { ...at, ...good }],
      [{ ...at, providerThreadId: "t-1" }, { ...at, providerThreadId: "t-1" }],
      [{ ...at, ...good, providerMessageId: 5, providerThreadId: null, internetMessageId: " " }, at],
      ...[undefined, null, {}, [], "x", 5, { providerId: null, sentAt: 5 }].map(
        (receipt): [unknown, Record<string, unknown>] => [receipt, { providerId: "asked", sentAt: expect.stringMatching(/^2.*Z$/) }],
      ),
    ];
    for (const [receipt, says] of CASES) {
      for (const record of [async () => undefined, () => { throw new Error("no record"); }]) {
        const roads = emailSend({ providers: [provider("@example/asked", "user", OWN, { answers: { receipt: () => receipt } })] });
        for (const road of ["module", "register(ctx)"] as const) {
          recorded.mockReset().mockImplementation(record as never);
          sent.mockClear();
          const answer = (await roads[road]({ ...MAIL, fromEmail: OWN })) as Record<string, unknown>;
          expect(sent).toHaveBeenCalledTimes(1);
          const result = road === "module" ? answer.structuredContent : answer;
          expect(result).toEqual({ sent: true, ...says });
          if (road === "module") {
            expect(answer.content).toEqual([{ type: "text", text: expect.any(String) }]);
            expect(JSON.parse((answer.content as { text: string }[])[0].text)).toEqual(result);
          }
          // The host keys a record by the message id: without one it would be another mail's.
          expect(recorded.mock.calls.map(([{ receipt: kept }]) => kept)).toEqual(says.providerMessageId ? [says] : []);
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
    [{ providers: [] }, RUN_ITEM, "No email was sent: the call does not name the address to send from."],
    [{ providers: [] }, {}, "No email was sent: you have no connected mailbox and no sending service you can use."],
    [{ providers: [at("@example/a", down)] }, {}, "No email was sent: a could not be read. Check that it is connected, then try again."],
    [{ providers: [at("@example/a", down), at("@example/b", down)] }, {}, "No email was sent: a and b could not be read. Check that they are connected, then try again."],
    [{ providers: [at("@example/a"), at("@example/b"), at("@example/c")] }, {}, "No email was sent: a, b and c can send. Name the address to send from."],
    [{ providers: [at("@example/a"), at("@example/b", down)] }, {}, "No email was sent: a can send, and it is not known whether b can. Name the address to send from."],
    [{ providers: [at("@example/a", { hidesAccount: true })] }, {}, "No email was sent: a does not say which address is its own. Name the address to send from."],
    [{ providers: [at("@example/a", { status: "not_connected" }), at("@example/b")] }, { connectorId: "a" }, "No email was sent: a is not connected. Connect it, then try again."],
    [{ providers: [at("@example/a")], mayUse: async () => ({}) as never }, call, "No email was sent: it could not be read whether you may use a. Try again. If it stays so, tell an administrator."],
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
    [{ providers: [], person: { userId: "u-1" } }, call, "No email provider can be used: the call or run belongs to no organization."],
    [{ providers: [], offersAccessRule: false }, call, "No email provider can be used: this Cinatra does not say who may use one. An administrator must update Cinatra."],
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

describe("the record of a sent mail", () => {
  describe("names the provider's package and the address, also when the call named none", () => {
    each(
      () => [mailbox()],
      async (send) => {
        await send(MAIL);
        expect(recorded).toHaveBeenCalledTimes(1);
        const [{ msg, routing }] = recorded.mock.calls[0];
        expect(msg.fromEmail).toBe("ada@example.com");
        expect(routing).toEqual({ connectorId: "mailbox", providerPackageName: MAILBOX, userId: "u-1", orgId: "o-1" });
      },
    );
  });
});
