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
};

/** What left: the provider's package, the address the mail really carries, and
 *  the person whose account sent. */
const sent = vi.fn((_packageName: string, _from: string | undefined, _userId: string | undefined) => undefined);

function provider(
  packageName: string,
  connectionScope: "user" | "instance",
  accountEmail: string,
  setup: Setup = {},
): Provider {
  const { status = "connected", aliases = [], hidesAccount = false } = setup;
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
      },
      getStatus: async () => {
        if (status === "fails") throw new Error("the store is down");
        return { status, accountEmail: hidesAccount ? undefined : accountEmail };
      },
      listFromAddresses: async () => {
        if (aliases === "fails") throw new Error("the list is down");
        return aliases.map((email) => ({ email }));
      },
      findReply: async () => null,
      send: async (message: EmailSystemMessage, options?: { userId?: string }) => {
        // Without custom senders it sends from its own address, whatever the mail names.
        sent(packageName, (supportsCustomFrom === true && message.fromEmail) || accountEmail, options?.userId);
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

const recorded = vi.fn(async (_input: { msg: EmailSystemMessage; routing: Record<string, unknown> }) => undefined);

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
      refuses("sales@example.com", "mailbox and other-mailbox both send from sales@example.com"),
    );
  });
  describe("a mailbox that is not connected owns nothing", () => {
    each(
      () => [mailbox({ status: "not_connected" }), service()],
      refuses("ada@example.com", "mailbox, which sends from ada@example.com, is not connected"),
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
      refuses("ada@example.com", "mailbox and other-mailbox both send from ada@example.com"),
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
    { status: ON, account: HIDDEN, aliases: LISTED, customFrom: CUSTOM, own: "no", alias: "owns", none: ALIAS },
    { status: ON, account: HIDDEN, aliases: UNLISTED, customFrom: CUSTOM, own: "may own", alias: "may own", none: UNREAD },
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
                    "off, known": refuses(from, `asked, which sends from ${from}, is not connected`),
                    off: refuses(from, `you can use sends from ${from}`),
                  }[relation];
                  await ask([asked], from, alone);

                  // Beside another owner of the same kind.
                  const besidePeer = {
                    owns: refuses(from, `asked and peer both send from ${from}`),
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
                const own = none === OWN || none === ALIAS;
                await ask([asked], undefined, own ? sends(undefined, ASKED, {}, none) : refuses(undefined, none));
                await ask(
                  [asked, provider(NEXT, otherKind, "next@example.com")],
                  undefined,
                  none === OUT
                    ? sends(undefined, NEXT, {}, "next@example.com")
                    : refuses(undefined, "asked and next can send. Name the address"),
                );
              });
            }

  it("the table holds every combination once", () => {
    expect(seen.size).toBe(3 * 2 * 2 * 3 * 2);
    const rows = TABLE.map((r) => r.status.length * r.account.length * r.aliases.length * r.customFrom.length);
    expect(rows.reduce((sum, n) => sum + n)).toBe(3 * 2 * 2 * 3);
  });

  it("a call that names the owner asks no other provider, so none is reported", async () => {
    const list = [provider(ASKED, "user", OWN, { aliases: "fails" }), provider(PEER, "user", ALIAS)];
    await ask(list, ALIAS, sends(ALIAS, PEER, { connectorId: "peer" }));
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
