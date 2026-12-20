import { afterEach, describe, it, expect, vi } from "vitest";
import { z } from "zod";

// `mcp/module.ts` and the facade import `server-only`, which throws outside a
// Next bundle.
vi.mock("server-only", () => ({}));
vi.mock("../facade", () => ({
  configureEmailSystem: vi.fn(),
  sendEmailThroughSystem: vi.fn(),
}));

import { registerEmailPrimitives } from "../mcp/module";
import { emailConnectorRegistry } from "../registry";

// cinatra#6461: the sending addresses an agent offers on its form come from
// this connector's read tool, called by a step of the agent's own flow without
// a model (`passthroughStep: "read"`). The answer is the merged
// `listFromAddresses` of every live email provider, in their order, each
// address once (the first wins), as rows a choice step offers.

type Alias = { email: string; displayName?: string };

function provider(id: string, list?: (opts?: { userId?: string }) => Promise<Alias[]>) {
  return {
    definition: { connectorId: id, name: id },
    send: vi.fn(),
    findReply: vi.fn(),
    getStatus: vi.fn(),
    ...(list ? { listFromAddresses: list } : {}),
  };
}

type Registered = {
  config: { outward?: unknown; passthroughStep?: unknown; inputSchema: z.ZodType };
  handler: (input: unknown, extra: unknown) => Promise<{
    content: Array<{ type: string; text: string }>;
    structuredContent?: unknown;
  }>;
};

function registerWith(providers: unknown[], actor: { userId?: string } | null): Registered {
  emailConnectorRegistry.setExternalResolver(() => providers as never);
  const tools = new Map<string, Registered>();
  registerEmailPrimitives(
    {
      registerTool(name: string, config: Registered["config"], handler: Registered["handler"]) {
        tools.set(name, { config, handler });
      },
    },
    async () => actor ?? {},
  );
  const tool = tools.get("email_sender_addresses_list");
  expect(tool).toBeDefined();
  return tool as Registered;
}

afterEach(() => {
  emailConnectorRegistry._clearForTests();
});

describe("email_sender_addresses_list", () => {
  it("is a read tool a flow step may call without a model, with an empty strict input", () => {
    const { config } = registerWith([], { userId: "u1" });
    expect(config.outward).toBe("none");
    expect(config.passthroughStep).toBe("read");
    expect(config.inputSchema.safeParse({}).success).toBe(true);
    expect(config.inputSchema.safeParse({ userId: "u2" }).success).toBe(false);
  });

  it("merges every provider's addresses for the acting person, in order, each address once", async () => {
    const gmail = vi.fn(async () => [
      { email: "ada@example.com", displayName: "Ada" },
      { email: "sales@example.com" },
    ]);
    const other = vi.fn(async () => [
      { email: "sales@example.com", displayName: "Sales" },
      { email: "ops@example.com", displayName: "Ops" },
    ]);
    const tool = registerWith(
      [provider("gmail", gmail), provider("plain"), provider("other", other)],
      { userId: "u1" },
    );
    const answer = await tool.handler({}, {});
    expect(gmail).toHaveBeenCalledWith({ userId: "u1" });
    expect(other).toHaveBeenCalledWith({ userId: "u1" });
    const expected = {
      items: [
        { id: "ada@example.com", title: "Ada <ada@example.com>", detail: "ada@example.com" },
        { id: "sales@example.com", title: "sales@example.com", detail: "sales@example.com" },
        { id: "ops@example.com", title: "Ops <ops@example.com>", detail: "ops@example.com" },
      ],
      total: 3,
    };
    expect(answer.structuredContent).toEqual(expected);
    expect(JSON.parse(answer.content[0].text)).toEqual(expected);
  });

  it("skips a provider that fails and drops rows without an address", async () => {
    const broken = vi.fn(async () => {
      throw new Error("down");
    });
    const odd = vi.fn(async () => [{ email: "" }, { nope: 1 } as unknown as Alias, { email: "a@example.com" }]);
    const tool = registerWith([provider("broken", broken), provider("odd", odd)], { userId: "u1" });
    expect((await tool.handler({}, {})).structuredContent).toEqual({
      items: [{ id: "a@example.com", title: "a@example.com", detail: "a@example.com" }],
      total: 1,
    });
  });

  it("answers an empty list when no provider gives an address", async () => {
    const tool = registerWith([provider("plain")], { userId: "u1" });
    expect((await tool.handler({}, {})).structuredContent).toEqual({ items: [], total: 0 });
  });

  it("refuses without an acting person and asks no provider", async () => {
    const list = vi.fn(async () => [{ email: "a@example.com" }]);
    const tool = registerWith([provider("gmail", list)], null);
    await expect(tool.handler({}, {})).rejects.toThrow(/no acting person/);
    expect(list).not.toHaveBeenCalled();
  });
});
