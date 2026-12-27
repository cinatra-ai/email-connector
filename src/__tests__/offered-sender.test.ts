// On main only the cases where the second mailbox alone offers the address fail.
import { describe, expect, it, vi } from "vitest";
import { register } from "../register";
import { registerEmailPrimitives } from "../mcp/module";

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

for (const path of ["register", "registerEmailPrimitives"]) {
  describe(path + " email_send", () => {
    function setup(boxes: Box[], userId?: string) {
      const route = vi.fn(async () => null);
      const save = vi.fn(async () => {});
      const routing = {
        resolveConnectorId: route,
        applyDevModeOverride: (msg: unknown) => msg,
        saveSentEmailObject: save,
      };
      const actor = async () => ({ userId });
      let send!: Handler;
      // Both registrations use the facade configured at activation.
      register({
        capabilities: {
          resolveProviders: (key: string) => key === "email-send"
            ? boxes.map((impl) => ({ impl }))
            : [{ impl: routing }],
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
      userId: string | undefined, overrides = {},
    ) {
      const { send, route, save } = setup(boxes, userId);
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
      const asked = outcome === "refuse" ? boxes[0].definition.connectorId : outcome;
      for (const box of boxes) {
        expect(box.send.mock.calls.map(([msg]) => msg.fromEmail)).toEqual(
          box.definition.connectorId === asked ? [fromEmail] : [],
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

    for (const first of ["ada", "news"] as const) {
      it(first + " sends when both offer the address", async () => {
        const boxes = [mailbox(first, ada), mailbox(first === "ada" ? "news" : "ada", ada)];
        expect(await check(boxes, ada, first, "person")).toHaveBeenCalledOnce();
      });

      for (const failure of ["status throws", "list rejects", "not an array", "bad row", "bad row after match"]) {
        it(first + " stays first when " + failure, async () => {
          const a = mailbox("ada");
          const n = mailbox("news");
          if (failure === "status throws") n.getStatus.mockImplementation(() => { throw new Error(); });
          if (failure === "list rejects") n.listFromAddresses.mockRejectedValue(new Error());
          if (failure === "not an array") n.listFromAddresses.mockResolvedValue({});
          if (failure === "bad row") n.listFromAddresses.mockResolvedValue([{ email: 1 }]);
          if (failure === "bad row after match") a.listFromAddresses.mockResolvedValue([{ email: ada }, {}]);
          const boxes = first === "ada" ? [a, n] : [n, a];
          const route = await check(boxes, ada, first === "ada" ? "ada" : "refuse", "person");
          expect(route).toHaveBeenCalledOnce();
        });
      }
    }

    it("skips a disconnected mailbox", async () => {
      const a = mailbox("ada");
      a.getStatus.mockResolvedValue({ status: "not_connected", accountEmail: ada });
      expect(await check([mailbox("news"), a], ada, "refuse", "person")).toHaveBeenCalledOnce();
      expect(a.listFromAddresses).not.toHaveBeenCalled();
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
      await expect(send({ ...message, fromEmail: ada })).rejects.toThrow("no email was sent: service cannot send from");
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
      ["missing person", undefined, ada, {}, "refuse"],
      ["blank person", "  ", ada, {}, "refuse"],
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
