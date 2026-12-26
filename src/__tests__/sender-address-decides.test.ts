import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailConnector } from "../contract";
import { configureEmailSystem, sendEmailThroughSystem } from "../facade";
import { emailConnectorRegistry } from "../registry";

vi.mock("server-only", () => ({}));

const own = "ada@example.com";
const alias = "sales@example.com";
const userId = "u-1";
const mail = { to: ["lee@example.com"], subject: "Hello", textBody: "Body" };
const read = vi.fn();
const sent = vi.fn();
const resolveConnectorId = vi.fn(async () => null);
const saveSentEmailObject = vi.fn(async (_input: unknown) => undefined);
const fails = () => { throw new Error("private details"); };

type Setup = {
  status?: () => unknown;
  list?: () => unknown;
  service?: boolean;
};

function provider(name: string, accountEmail = own, setup: Setup = {}): EmailConnector {
  return {
    definition: {
      connectorId: name, name, slug: name, description: "", settingsHref: "",
      connectionScope: setup.service ? "instance" : "user",
      supportsCustomFrom: !setup.service,
    },
    async getStatus(options) {
      read(name, "state", options);
      if (setup.status) return setup.status() as never;
      return { status: "connected" as const, accountEmail };
    },
    async listFromAddresses(options) {
      read(name, "list", options);
      if (setup.list) return setup.list() as never;
      return [{ email: alias }];
    },
    async send(message, options) {
      sent(name, message, options);
      return { providerId: name, providerMessageId: "m-1", sentAt: "2026-01-01T00:00:00Z" };
    },
    findReply: async () => null,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  emailConnectorRegistry._clearForTests();
  configureEmailSystem({ resolveConnectorId, saveSentEmailObject, applyDevModeOverride: (msg) => msg });
});

afterEach(() => {
  vi.restoreAllMocks();
  emailConnectorRegistry._clearForTests();
});

async function refuses(call: Promise<unknown>, reason: string) {
  await expect(call).rejects.toThrow(new Error("No email was sent: " + reason));
  expect(sent).not.toHaveBeenCalled();
  expect(saveSentEmailObject).not.toHaveBeenCalled();
  expect(resolveConnectorId).not.toHaveBeenCalled();
}

const box = provider("box");
const news = provider("news", "news@example.com");
const quotedSales = '"Sales <news@example.com>" <ada@example.com>';
const other = provider("other");
const service = provider("service", own, { service: true });
const brokenList = provider("box", own, { list: fails });
const down = provider("box", own, { status: fails });
const off = provider("box", own, { status: () => ({ status: "not_connected", accountEmail: own }) });
const incomplete = provider("other", own, { status: () => ({ status: "incomplete", accountEmail: own }) });
const unknown = "it is not known whether box can send from ada@example.com. box could not be read. Check that it is connected, then try again.";
const nobody = (address: string) =>
  `no mailbox or sending service you can use sends from ${address}. Connect the mailbox of that address, or refresh its sending addresses.`;

for (const reverse of [false, true]) {
  describe(reverse ? "reverse registration order" : "registration order", () => {
    function install(providers: EmailConnector[]) {
      for (const p of reverse ? [...providers].reverse() : providers) emailConnectorRegistry.register(p);
    }

    const deliveries: [string, EmailConnector[], string, string, string?, string?][] = [
      ["mailbox before service", [box, service], own, "box"],
      ["known service beside unreadable mailbox", [down, service], own, "service"],
      ["mailbox beside unreadable mailbox", [down, other], own, "other"],
      ["service beside disconnected mailbox", [off, service], own, "service"],
      ["listed address before service", [box, provider("service", alias, { service: true })], alias, "box"],
      ["blank provider id", [box], own, "box", "  "],
      ["named service owns the address", [box, service], own, "service", "service"],
      ["named mailbox breaks a tie", [box, other], own, "other", "other"],
      ["account needs no list", [brokenList], own, "box"],
      ["bare address", [box], " ada@example.com ", "box", undefined, own],
      ["quoted address in the name", [box, news], quotedSales, "box", undefined, own],
      ["quoted comma", [box], '"Lovelace, Ada" <ada@example.com>', "box", undefined, own],
      ["escaped quote", [box, news], '"Sales \\" <news@example.com>" <ada@example.com>', "box", undefined, own],
      ["unquoted comma", [box], "Lovelace, Ada <ada@example.com>", "box", undefined, own],
      ["trim spaces and keep case", [box], " Ada < ADA@EXAMPLE.COM > ", "box", undefined, "ADA@EXAMPLE.COM"],
      ["listed address with no account", [provider("box", own, {
        status: () => ({ status: "connected", accountEmail: null }),
        list: () => [{ email: "Ada <ADA@EXAMPLE.COM>" }],
      })], own, "box"],
    ];
    for (const [label, providers, fromEmail, id, connectorId, address = fromEmail] of deliveries) {
      it(label, async () => {
        install(providers);
        const message = { ...mail, fromEmail };
        const original = structuredClone(message);
        const expected = { ...original, fromEmail: address };
        await sendEmailThroughSystem(message, { userId, connectorId, senderIdentityId: "id-1" });
        expect(sent.mock.calls).toEqual([[id, expected, { userId }]]);
        expect(sent.mock.calls[0][1]).not.toBe(message);
        expect(message).toEqual(original);
        expect(resolveConnectorId).not.toHaveBeenCalled();
        expect(saveSentEmailObject).toHaveBeenCalledWith(expect.objectContaining({
          msg: expected,
          routing: expect.objectContaining({ connectorId: id, senderIdentityId: "id-1" }),
        }));
        if (connectorId || providers.includes(brokenList)) {
          expect(read.mock.calls).toEqual([[id, "state", { userId }]]);
        }
        if (providers.includes(down)) expect(console.warn).toHaveBeenCalledTimes(1);
      });
    }

    const refusals: [string, EmailConnector[], string, string, string?][] = [
      ["two mailboxes", [box, other, service], own, "box and other each send from ada@example.com. Name one of them."],
      ["two services", [service, provider("other", own, { service: true })], own,
        "other and service each send from ada@example.com. Name one of them."],
      ["unknown before off", [down, incomplete], own, unknown],
      ["two unknown", [down, provider("other", own, { status: fails })], own,
        "it is not known whether box and other can send from ada@example.com. box and other could not be read. Check that they are connected, then try again."],
      ["off", [off], own, "ada@example.com belongs to box, which is not connected. Connect it, then try again."],
      ["incomplete and off", [incomplete, off], own,
        "ada@example.com belongs to box and other, which are not connected. Connect one of them, then try again."],
      ["listed while off", [off], alias, "sales@example.com belongs to box, which is not connected. Connect it, then try again."],
      ["no providers", [], own, nobody(own)],
      ["fixed sender cannot use its list", [service], alias, nobody(alias)],
      ["only the address in the name is owned", [news], quotedSales, nobody(quotedSales)],
      ["numeric domains", [provider("box", "ada@2130706433")], "ada@127.1", nobody("ada@127.1")],
      ["named non-owner", [box, service], alias, "service cannot send from sales@example.com.", "service"],
      ["named unreadable mailbox", [down, service], own, unknown, "box"],
      ["missing provider", [box], own, '"gone" is not an email provider you can use.', "gone"],
    ];
    for (const [label, providers, fromEmail, reason, connectorId] of refusals) {
      it(label, async () => {
        install(providers);
        await refuses(sendEmailThroughSystem({ ...mail, fromEmail }, { userId, connectorId }), reason);
        if (connectorId) {
          expect(read.mock.calls).toEqual(connectorId === "gone" ? [] : [[connectorId, "state", { userId }]]);
        }
      });
    }
  });
}

describe("unreadable sender refused before asking providers", () => {
  for (const fromEmail of [
    "news@example.com, Ada <ada@example.com>",
    "<news@example.com> <ada@example.com>",
    "ada@example.com, news@example.com",
    "ada@example.com; news@example.com",
    '"Ada <ada@example.com>',
    "Ada <ada@example.com> extra",
    "Ada <ada@example.com",
    "ada@example.com>",
    ">ada@example.com<",
    '"Ada <ada@example.com>"',
    "Ada <>",
  ]) {
    it(fromEmail, async () => {
      emailConnectorRegistry.register(box);
      await refuses(sendEmailThroughSystem({ ...mail, fromEmail }, { userId }), nobody(fromEmail));
      expect(read).not.toHaveBeenCalled();
    });
  }

  it("refuses long runs of opening brackets and unmatched quotes", async () => {
    emailConnectorRegistry.register(box);
    for (const fromEmail of ["<".repeat(100_001), '"'.repeat(100_001)]) {
      await refuses(sendEmailThroughSystem({ ...mail, fromEmail }, { userId }), nobody(fromEmail));
    }
    expect(read).not.toHaveBeenCalled();
  });
});

describe("an unreadable answer leaves ownership unknown", () => {
  const match = { email: own };
  const broken = { get email() { return fails(); } };
  const cases: [string, Setup][] = [
    ["state throws", { status: fails }],
    ["state missing", { status: () => undefined }],
    ["unknown state", { status: () => ({ status: "odd", accountEmail: own }) }],
    ["numeric account", { status: () => ({ status: "connected", accountEmail: 5 }) }],
    ["list throws", { list: fails }],
    ["no array", { list: () => ({}) }],
  ];
  for (const [label, row] of [["null", null], ["missing email", {}], ["number", { email: 5 }], ["getter throws", broken]] as const) {
    cases.push([label + " first", { list: () => [row, match] }], [label + " last", { list: () => [match, row] }]);
  }
  for (const [label, setup] of cases) {
    it(label, async () => {
      emailConnectorRegistry.register(provider("box", alias, { list: () => [match], ...setup }));
      await refuses(sendEmailThroughSystem({ ...mail, fromEmail: own }, { userId }), unknown);
      expect(vi.mocked(console.warn).mock.calls).toEqual([["[email-connector] box could not be read."]]);
    });
  }
});

describe("the person on a direct send", () => {
  for (const id of [undefined, "", "   ", "\t", userId]) {
    if (id !== userId) {
      it(`uses host routing for a named address with userId ${JSON.stringify(id)}`, async () => {
        emailConnectorRegistry.register(down);
        emailConnectorRegistry.register(other);
        const message = { ...mail, fromEmail: own };
        await sendEmailThroughSystem(message, { userId: id });
        expect(resolveConnectorId).toHaveBeenCalledWith(expect.objectContaining({ userId: undefined }));
        expect(read).not.toHaveBeenCalled();
        expect(sent.mock.calls).toStrictEqual([["box", message, { userId: undefined }]]);
      });
    }
    for (const fromEmail of [undefined, " \t"]) {
      it(`uses host routing for ${JSON.stringify(id)} with From ${JSON.stringify(fromEmail)}`, async () => {
        emailConnectorRegistry.register(down);
        const message = { ...mail, fromEmail };
        const person = id === userId ? userId : undefined;
        await sendEmailThroughSystem(message, { userId: id });
        expect(resolveConnectorId).toHaveBeenCalledWith(expect.objectContaining({ userId: person }));
        expect(read).not.toHaveBeenCalled();
        expect(sent.mock.calls).toEqual([["box", message, { userId: person }]]);
      });
    }
  }
});
