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
type Setup = { status?: "connected" | "not_connected"; aliases?: string[]; fails?: boolean };

/** What left: the provider's package, the address and the person whose account sent. */
const sent = vi.fn((_packageName: string, _from: string | undefined, _userId: string | undefined) => undefined);

function provider(
  packageName: string,
  connectionScope: "user" | "instance",
  accountEmail: string | undefined,
  { status = "connected", aliases = [], fails = false }: Setup = {},
): Provider {
  const name = packageName.slice("@example/".length);
  return {
    packageName,
    impl: {
      definition: { connectorId: name, name, slug: name, description: "", settingsHref: "", connectionScope },
      getStatus: async () => {
        if (fails) throw new Error("the store is down");
        return { status, accountEmail };
      },
      listFromAddresses: async () => aliases.map((email) => ({ email })),
      findReply: async () => null,
      send: async (message: EmailSystemMessage, options?: { userId?: string }) => {
        sent(packageName, message.fromEmail, options?.userId);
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

const sends = (from: string | undefined, by: string, call: Record<string, unknown> = {}) => async (send: Handler) => {
  await send({ ...MAIL, ...(from === undefined ? {} : { fromEmail: from }), ...call });
  expect(sent.mock.calls.map(([packageName]) => packageName)).toEqual([by]);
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
    each(both, async (send) => {
      await send({ ...MAIL, fromEmail: " Sales@Example.com " });
      expect(sent.mock.calls).toEqual([[MAILBOX, "sales@example.com", "u-1"]]);
    });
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
  describe("a mailbox that cannot be read is named, and the service does not take its place", () => {
    each(
      () => [mailbox({ fails: true }), service("ada@example.com")],
      refuses("ada@example.com", "mailbox could not be read"),
    );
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
      async (send) => {
        await send(MAIL);
        expect(sent.mock.calls).toEqual([[SERVICE, "news@example.com", "u-1"]]);
      },
    );
  });
  describe("two usable providers: the call is asked for the address", () => {
    each(() => [mailbox(), service()], refuses(undefined, "mailbox and service can send. Name the address"));
  });
  describe("a second provider that cannot be read counts", () => {
    each(() => [mailbox({ fails: true }), service()], refuses(undefined, "Name the address to send from"));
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
        await sends(undefined, MAILBOX)(send);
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
