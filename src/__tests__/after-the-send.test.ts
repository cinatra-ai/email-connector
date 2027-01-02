import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureEmailSystem, sendEmailThroughSystem } from "../facade";
import { registerEmailPrimitives } from "../mcp/module";
import { register } from "../register";
import { allUsable, openAccess } from "./open-access";

vi.mock("server-only", () => ({}));

const mail = { to: ["lee@example.com"], subject: "Hello", textBody: "Body" };
const actor = { userId: "person" };
const inOrganization = { ...actor, orgId: "org", organizationId: "org" };
const fields = {
  providerId: "native", providerMessageId: "m", providerThreadId: "t",
  internetMessageId: "<m@example.com>", sentAt: "2001-01-01T00:00:00Z",
};
const fallback = { providerId: "box", sentAt: "2026-01-01T00:00:00.000Z" };
const noId = "[email-connector] no record of a sent email: Box named no message id (send succeeded)";
const failed = "[email-connector] sent-email object write failed (send succeeded): ";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(fallback.sentAt));
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Path = "register" | "module" | "facade";
type Handler = (input: unknown) => Promise<unknown>;
type Writer = (input: { receipt: unknown }) => Promise<void>;
const save: Writer = async () => undefined;

it("reads the connector, writer and correlation before sending", async () => {
  let accepted = false;
  function beforeSend<T>(value: T): T {
    if (accepted) throw new Error("late read");
    return value;
  }
  const record = vi.fn(save);
  const send = vi.fn(async () => {
    accepted = true;
    return fields;
  });
  const message = { ...mail, fromEmail: "sender@example.com" };
  const connector = {
    get definition() { return beforeSend({ connectorId: "box", name: "Box", supportsCustomFrom: true }); },
    getStatus: async () => ({ status: "connected" }),
    listFromAddresses: async () => [{ email: message.fromEmail }],
    send,
  };
  configureEmailSystem({
    resolveConnectorId: async () => { throw new Error("unexpected host lookup"); },
    resolveConnectorProviders: () => [connector as never],
    usableConnectors: allUsable,
    applyDevModeOverride: (msg) => msg,
    get saveSentEmailObject() { return beforeSend(record); },
  });
  const correlation = { campaignId: "campaign" };
  const answer = await sendEmailThroughSystem(message, {
    get userId() { return beforeSend(actor.userId); },
    get orgId() { return beforeSend("org"); },
    get senderIdentityId() { return beforeSend(undefined); },
    get correlation() { return beforeSend(correlation); },
  });
  expect(answer).toStrictEqual({ sent: true, ...fields });
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(message, actor);
  expect(record).toHaveBeenCalledWith({
    msg: message, correlation, receipt: fields,
    routing: { connectorId: "box", userId: actor.userId, orgId: "org", senderIdentityId: undefined },
  });
});

function setup(path: Path, receipt: () => unknown, writer: Writer | null = save, name = "Box") {
  const send = vi.fn(async () => receipt());
  const record = vi.fn(writer ?? save);
  const provider = {
    definition: { connectorId: "box", name },
    getStatus: vi.fn(), findReply: vi.fn(), send,
  };
  const routing = {
    resolveConnectorId: async () => "box",
    applyDevModeOverride: (msg: unknown) => msg,
    saveSentEmailObject: writer ? record : undefined,
  };
  const handlers: Record<string, Handler> = {};
  register({
    capabilities: {
      resolveProviders(key: string) {
        if (key === "@cinatra-ai/host:email-routing") return [{ packageName: "@example/host", impl: routing }];
        if (key === "@cinatra-ai/host:connector-access") return openAccess;
        return key === "email-send" ? [{ packageName: "@example/box", impl: provider }] : [];
      },
    },
    authSession: { getActor: async () => inOrganization },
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
  }, async () => inOrganization);
  handlers.facade = () => sendEmailThroughSystem(mail, inOrganization);

  async function check(expected: object) {
    const answer = await handlers[path](mail);
    expect(send).toHaveBeenCalledTimes(1);
    const result = { sent: true, ...expected };
    if (path === "module") {
      const { content, structuredContent } = answer as { content: { text: string }[]; structuredContent: unknown };
      expect(structuredContent).toStrictEqual(result);
      expect(content).toEqual([{ type: "text", text: expect.any(String) }]);
      expect(JSON.parse(content[0].text)).toStrictEqual(result);
    } else {
      expect(answer).toStrictEqual(result);
      expect(JSON.parse(JSON.stringify(answer))).toStrictEqual(result);
    }
    const writes = writer && "providerMessageId" in expected ? [expected] : [];
    expect(record.mock.calls.map(([input]) => input.receipt)).toStrictEqual(writes);
  }
  return { check, send, record, call: () => handlers[path](mail) };
}

it("keeps a mailbox address out of the warning even without a writer", async () => {
  await setup("facade", () => null, null, "sender@example.com").check(fallback);
  expect(vi.mocked(console.warn).mock.calls).toEqual([[noId.replace("Box", "Provider")]]);
});

const unreadable = { toString() { throw new Error("cannot stringify"); } };
const writers: [string, Writer | null, string?][] = [
  ["throws", () => { throw new Error("down"); }, "down"],
  ["rejects", async () => { throw new Error("down"); }, "down"],
  ["rejects with unreadable text", () => Promise.reject(unreadable), "unknown error"],
  ["never answers", () => new Promise<void>(() => {})],
  ["is absent", null],
];

for (const path of ["register", "module", "facade"] as const) {
  describe(path, () => {
    it("returns exactly the receipt fields and sent", async () => {
      await setup(path, () => fields).check(fields);
      expect(console.warn).not.toHaveBeenCalled();
    });

    for (const receipt of [undefined, null, "text", {}]) {
      it(`accepts a receipt of ${JSON.stringify(receipt)}`, async () => {
        await setup(path, () => receipt).check(fallback);
        expect(vi.mocked(console.warn).mock.calls).toEqual([[noId]]);
      });
    }

    for (const broken of Object.keys(fields)) {
      for (const fault of ["throws", "blank", "number"]) {
        it(`${broken} is unreadable (${fault})`, async () => {
          const reads: string[] = [];
          const receipt = {};
          for (const [key, value] of Object.entries(fields)) {
            Object.defineProperty(receipt, key, {
              enumerable: true,
              get() {
                reads.push(key);
                if (key !== broken) return value;
                if (fault === "throws") throw new Error(key);
                return fault === "blank" ? "  " : 42;
              },
            });
          }
          const readable = Object.fromEntries(Object.entries(fields).filter(([key]) => key !== broken));
          await setup(path, () => receipt).check({ ...fallback, ...readable });
          expect(reads.sort()).toEqual(Object.keys(fields).sort());
          expect(vi.mocked(console.warn).mock.calls).toEqual(broken === "providerMessageId" ? [[noId]] : []);
        });
      }
    }

    for (const [label, writer, error] of writers) {
      it(`writer ${label}`, async () => {
        await setup(path, () => fields, writer).check(fields);
        if (error) await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
        expect(vi.mocked(console.warn).mock.calls).toEqual(error ? [[failed + error]] : []);
      });
    }

    for (const receipt of [undefined, fields]) {
      it(`guards a throwing warning ${receipt ? "on write failure" : "without an id"}`, async () => {
        vi.mocked(console.warn).mockImplementation(() => { throw new Error("log failed"); });
        await setup(path, () => receipt, () => Promise.reject("down")).check(receipt ?? fallback);
        await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
        expect(vi.mocked(console.warn).mock.calls).toEqual([[receipt ? failed + "down" : noId]]);
      });
    }

    it("propagates a send failure and writes nothing", async () => {
      const failure = new Error("send failed");
      const { call, send, record } = setup(path, () => { throw failure; });
      await expect(call()).rejects.toBe(failure);
      expect(send).toHaveBeenCalledTimes(1);
      expect(record).not.toHaveBeenCalled();
      expect(console.warn).not.toHaveBeenCalled();
    });
  });
}
