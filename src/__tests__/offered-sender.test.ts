// On main, the plain and padded addresses fail with news before ada.
// So do the first shared mailbox sending, the mailbox being replaced,
// and listAll matching get for a shared id without a direct registration.
import { describe, expect, it, vi } from "vitest";
import { emailConnectorRegistry as registry } from "../registry";
import { register } from "../register";
import { registerEmailPrimitives } from "../mcp/module";
import { openAccess } from "./open-access";

vi.mock("server-only", () => ({}));

const ada = "ada@example.com";
const message = { to: "reader@example.com", subject: "Hello", textBody: "Body" };

function mailbox(id: string, email = id + "@example.com") {
  return {
    definition: { connectorId: id, name: id, supportsCustomFrom: true },
    getStatus: vi.fn(async () => ({ status: "connected", accountEmail: email })),
    listFromAddresses: vi.fn(async (): Promise<unknown> => [{ email }]),
    findReply: async () => null,
    send: vi.fn(async ({ fromEmail }: { fromEmail?: string }) => {
      const text = fromEmail?.trim() || email;
      const address = (/<([^>]+)>/.exec(text)?.[1] ?? text).trim().toLowerCase();
      if (address !== email.toLowerCase()) throw new Error("Cannot send as this address");
      return { providerId: id, providerMessageId: "m", sentAt: "2026-01-01T00:00:00Z" };
    }),
  };
}

type Box = ReturnType<typeof mailbox>;
type Handler = (input: unknown) => Promise<unknown>;
type Outcome = "ada" | "news" | "refuse";
const sets = [["ada"], ["news"], ["ada", "news"], ["news", "ada"]];
type Row = [string, Outcome, Outcome, Outcome, Outcome];

// Sender, ada only, news only, ada then news, news then ada.
const offered: Row[] = [
  [ada, "ada", "refuse", "ada", "ada"],
  [" ADA@example.com ", "ada", "refuse", "ada", "ada"],
];
const asToday: Row[] = [
  ["Ada <ada@example.com>", "ada", "refuse", "ada", "refuse"],
  ["<ada@example.com>", "ada", "refuse", "ada", "refuse"],
  ["mailto:ada@example.com", "refuse", "refuse", "refuse", "refuse"],
  ["ada@example.com(work)", "refuse", "refuse", "refuse", "refuse"],
  ['"ada@example.com"', "refuse", "refuse", "refuse", "refuse"],
  ["ada@example.com.", "refuse", "refuse", "refuse", "refuse"],
  ["ada@example.com, news@example.com", "refuse", "refuse", "refuse", "refuse"],
  ["news@example.com Ada <ada@example.com>", "ada", "refuse", "ada", "refuse"],
  ["Ada <ada@example.com>, News <news@example.com>", "ada", "refuse", "ada", "refuse"],
  ['"Sales <news@example.com>" <ada@example.com>', "refuse", "news", "refuse", "news"],
  ['news@example.com, "Sales <news@example.com>" <ada@example.com>', "refuse", "news", "refuse", "news"],
  ['<"ada smith"@example.com>, <news@example.com>', "refuse", "refuse", "refuse", "refuse"],
  ["Ada", "refuse", "refuse", "refuse", "refuse"],
  ["sam@example.com", "refuse", "refuse", "refuse", "refuse"],
];

// One connected mailbox, ada, offers the address. What is known of the other
// one decides whether ada is found or the host decides as before.
const otherMailbox: [string, (box: Box) => void, "found" | "host"][] = [
  ["connected, offers another address", () => {}, "found"],
  ["connected, offers no address", (box) => box.listFromAddresses.mockResolvedValue([]), "found"],
  ["connected, offers the address too", (box) => box.listFromAddresses.mockResolvedValue([{ email: ada }]), "host"],
  ["connected, its list throws", (box) => box.listFromAddresses.mockRejectedValue(new Error()), "host"],
  ["connected, its list is not a list", (box) => box.listFromAddresses.mockResolvedValue({}), "host"],
  ["connected, its list has an unreadable row", (box) => box.listFromAddresses.mockResolvedValue([{ email: 1 }]), "host"],
  ["connected, an unreadable row after the address", (box) => box.listFromAddresses.mockResolvedValue([{ email: ada }, {}]), "host"],
  ["without a list", (box) => { Reflect.deleteProperty(box, "listFromAddresses"); }, "found"],
  ["not connected", (box) => box.getStatus.mockResolvedValue({ status: "not_connected", accountEmail: "" }), "found"],
  ["incomplete", (box) => box.getStatus.mockResolvedValue({ status: "incomplete", accountEmail: "" }), "found"],
  ["its status is missing", (box) => box.getStatus.mockResolvedValue({} as never), "host"],
  ["its status is not a known one", (box) => box.getStatus.mockResolvedValue({ status: "paused", accountEmail: "" }), "host"],
  ["its status is empty", (box) => box.getStatus.mockResolvedValue(null as never), "host"],
  ["its status throws", (box) => box.getStatus.mockImplementation(() => { throw new Error(); }), "host"],
];

for (const path of ["register", "registerEmailPrimitives"]) {
  describe(path + " email_send", () => {
    function setup(boxes: Box[], userId?: string, hostAnswer: string | null = null) {
      const route = vi.fn(async () => hostAnswer);
      const save = vi.fn(async () => {});
      const routing = {
        resolveConnectorId: route,
        applyDevModeOverride: (msg: unknown) => msg,
        saveSentEmailObject: save,
      };
      const actor = async () => ({ userId, orgId: "org", organizationId: "org" });
      let send!: Handler;
      // Both registrations use the facade configured at activation.
      register({
        capabilities: {
          resolveProviders: (key: string) => key === "email-send"
            ? boxes.map((impl) => ({ packageName: "@example/mailbox", impl }))
            : key === "@cinatra-ai/host:connector-access" ? openAccess : [{ impl: routing }],
          registerProvider: vi.fn(),
        },
        authSession: { getActor: actor },
        mcp: {
          registerTool(tool: { name: string; handler: Handler }) {
            if (path === "register" && tool.name === "email_send") send = tool.handler;
          },
        },
      } as never);
      if (path === "registerEmailPrimitives") {
        registerEmailPrimitives({
          registerTool(name: string, _config: unknown, handler: Handler) {
            if (name === "email_send") send = handler;
          },
        }, actor);
      }
      return { send, route, save };
    }

    async function check(
      boxes: Box[], fromEmail: string | undefined, outcome: Outcome,
      userId: string | undefined, overrides = {}, hostAnswer?: string,
    ) {
      const { send, route, save } = setup(boxes, userId, hostAnswer);
      const result = send({ ...message, fromEmail, ...overrides });
      if (outcome === "refuse") {
        await expect(result).rejects.toThrow("Cannot send as this address");
        expect(save).not.toHaveBeenCalled();
      } else {
        await result;
        expect(save).toHaveBeenCalledWith(expect.objectContaining({
          routing: expect.objectContaining({ connectorId: outcome }),
        }));
      }
      const asked = outcome === "refuse"
        ? boxes[0]
        : boxes.find((box) => box.definition.connectorId === outcome);
      for (const box of boxes) {
        expect(box.send.mock.calls.map(([msg]) => msg.fromEmail)).toEqual(
          box === asked ? [fromEmail] : [],
        );
      }
      return route;
    }

    for (const [group, rows] of [["offered", offered], ["as today", asToday]] as const) {
      describe(group, () => {
        for (const [text, ...answers] of rows) {
          sets.forEach((ids, i) => {
            it(ids.join(" then ") + " with " + text, async () => {
              const boxes = ids.map((id) => mailbox(id));
              const route = await check(boxes, text, answers[i], "person");
              if (group === "as today" || answers[i] === "refuse") {
                expect(route).toHaveBeenCalledOnce();
              } else if (ids[0] !== answers[i]) {
                expect(route).not.toHaveBeenCalled();
                for (const box of boxes) {
                  expect(box.getStatus).toHaveBeenCalledWith({ userId: "person" });
                  expect(box.listFromAddresses).toHaveBeenCalledWith({ userId: "person" });
                }
              }
            });
          });
        }
      });
    }

    for (const [state, arrange, road] of otherMailbox) {
      for (const order of ["first", "second"] as const) {
        it("with another mailbox " + order + ": " + state + ", " + (road === "found" ? "ada sends" : "the host decides"), async () => {
          const other = mailbox("news");
          arrange(other);
          const a = mailbox("ada");
          const boxes = order === "first" ? [other, a] : [a, other];
          const outcome = road === "found" || order === "second" ? "ada" : "refuse";
          const route = await check(boxes, ada, outcome, "person");
          expect(route).toHaveBeenCalledTimes(road === "found" ? 0 : 1);
        });
      }
    }

    it("sends through the first mailbox with a shared id when it offers the address", async () => {
      const boxes = [mailbox("news"), mailbox("ada"), mailbox("ada", "other@example.com")];
      expect(await check(boxes, ada, "ada", "person")).not.toHaveBeenCalled();
    });

    it("falls back to news when only the second mailbox with a shared id offers the address", async () => {
      const boxes = [mailbox("news"), mailbox("ada", "other@example.com"), mailbox("ada")];
      expect(await check(boxes, ada, "refuse", "person")).toHaveBeenCalledOnce();
    });

    for (const direct of [false, true]) {
      it("listAll and get agree " + (direct ? "with" : "without") + " a direct registration", () => {
        const news = mailbox("news");
        const first = mailbox("ada");
        const winner = direct ? mailbox("ada") : first;
        try {
          setup([news, first, mailbox("ada")]);
          if (direct) registry.register(winner as never);
          const all = registry.listAll();
          expect(all).toHaveLength(2);
          expect(all[0]).toBe(news);
          expect(all[1]).toBe(winner);
          expect(registry.get("ada")).toBe(winner);
        } finally {
          registry._clearForTests();
        }
      });
    }

    it("sends through the mailbox that offered the address even if it is replaced", async () => {
      const original = mailbox("ada");
      const replacement = mailbox("ada");
      const boxes = [mailbox("news"), original];
      original.listFromAddresses.mockImplementation(async () => {
        boxes[1] = replacement;
        return [{ email: ada }];
      });
      const { send } = setup(boxes, "person");
      await send({ ...message, fromEmail: ada });
      expect(original.send).toHaveBeenCalledOnce();
      expect(replacement.send).not.toHaveBeenCalled();
    });

    it("uses the host's choice for a sender with a display name", async () => {
      const boxes = [mailbox("news"), mailbox("ada")];
      const route = await check(boxes, "Ada <ada@example.com>", "ada", "person", {}, "ada");
      expect(route).toHaveBeenCalledOnce();
    });

    it("uses the host's choice for a sender identity", async () => {
      const boxes = [mailbox("news"), mailbox("ada")];
      const identity = { senderIdentityId: "identity" };
      const route = await check(boxes, ada, "ada", "person", identity, "ada");
      expect(route).toHaveBeenCalledWith(expect.objectContaining(identity));
    });

    for (const status of ["not_connected", "incomplete"]) {
      it("skips the mailbox that has the address when it is " + status, async () => {
        const a = mailbox("ada");
        a.getStatus.mockResolvedValue({ status, accountEmail: ada });
        expect(await check([mailbox("news"), a], ada, "refuse", "person")).toHaveBeenCalledOnce();
        expect(a.listFromAddresses).not.toHaveBeenCalled();
      });
    }

    for (const listed of [true, false]) {
      it("the other providers can " + (listed ? "be listed: ada sends" : "not be listed: the host decides"), async () => {
        const news = mailbox("news");
        const a = mailbox("ada");
        try {
          const { send, route } = setup([news, a], "person");
          registry.register(news as never);
          registry.register(a as never);
          if (!listed) registry.setExternalResolver(() => { throw new Error("no list"); });
          const result = send({ ...message, fromEmail: ada });
          if (listed) {
            await result;
            expect(route).not.toHaveBeenCalled();
            expect(a.send).toHaveBeenCalledOnce();
          } else {
            await expect(result).rejects.toThrow("Cannot send as this address");
            expect(route).toHaveBeenCalledOnce();
            expect(a.getStatus).not.toHaveBeenCalled();
            expect(a.send).not.toHaveBeenCalled();
          }
        } finally {
          registry._clearForTests();
        }
      });
    }

    it("the host decides when the matching mailbox has an unreadable row after the address", async () => {
      const a = mailbox("ada");
      a.listFromAddresses.mockResolvedValue([{ email: ada }, {}]);
      expect(await check([mailbox("news"), a], ada, "refuse", "person")).toHaveBeenCalledOnce();
    });

    it("keeps spaces in list rows", async () => {
      const a = mailbox("ada");
      a.listFromAddresses.mockResolvedValue([{ email: " ada@example.com " }]);
      expect(await check([mailbox("news"), a], ada, "refuse", "person")).toHaveBeenCalledOnce();
    });

    it("counts repeated rows once per mailbox", async () => {
      const a = mailbox("ada");
      a.listFromAddresses.mockResolvedValue([{ email: "ADA@example.com" }, { email: "ADA@example.com" }]);
      expect(await check([mailbox("news"), a], ada, "ada", "person")).not.toHaveBeenCalled();
    });

    it("refuses at the service when the mailbox has no list", async () => {
      const service = mailbox("service", ada);
      service.definition.supportsCustomFrom = false;
      const a = mailbox("ada");
      Reflect.deleteProperty(a, "listFromAddresses");
      const { send, route } = setup([service, a], "person");
      expect(await send({ ...message, fromEmail: ada })).toEqual({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining("no email was sent: service cannot send from") }],
      });
      expect(route).toHaveBeenCalledOnce();
      expect(service.getStatus).not.toHaveBeenCalled();
      expect(service.listFromAddresses).not.toHaveBeenCalled();
      expect(a.getStatus).not.toHaveBeenCalled();
      expect(service.send).not.toHaveBeenCalled();
      expect(a.send).not.toHaveBeenCalled();
    });

    for (const [label, userId, sender, overrides, outcome] of [
      ["connector", "person", ada, { connectorId: "news" }, "refuse"],
      ["identity", "person", ada, { senderIdentityId: "identity" }, "refuse"],
      ["missing sender", "person", undefined, {}, "news"],
      ["blank sender", "person", "  ", {}, "news"],
    ] as const) {
      it("asks no mailbox for a list with " + label, async () => {
        const boxes = [mailbox("news"), mailbox("ada")];
        expect(await check(boxes, sender, outcome, userId, overrides)).toHaveBeenCalledOnce();
        for (const box of boxes) {
          expect(box.getStatus).not.toHaveBeenCalled();
          expect(box.listFromAddresses).not.toHaveBeenCalled();
        }
      });
    }
  });
}
