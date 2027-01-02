import { describe, it, expect, vi } from "vitest";
import { z } from "zod";

// `register.ts`, `mcp/module.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));
vi.mock("../facade", () => ({
  configureEmailSystem: vi.fn(),
  sendEmailThroughSystem: vi.fn(),
}));

import { register } from "../register";
import { registerEmailPrimitives } from "../mcp/module";
import { openAccess } from "./open-access";

// cinatra#6461: the sending addresses an agent offers on its form come from
// this connector's read tool, called by a step of the agent's own flow without
// a model (`passthroughStep: "read"`). The answer is the merged
// `listFromAddresses` of every live `email-send` provider, in their order, each
// address once (the first wins), as rows a choice step offers. The tool is
// registered by `register(ctx)` only, so the host classifies it as an
// extension tool by its registration and core names no tool of this connector.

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
  outward?: unknown;
  passthroughStep?: unknown;
  inputSchema: z.ZodType;
  handler: (input: unknown) => Promise<unknown>;
};

const registerProvider = vi.fn();

function registerWith(providers: unknown[], actor: { userId?: string } | null): Registered {
  const tools: Array<Record<string, unknown>> = [];
  const routing = { resolveConnectorId: vi.fn(), applyDevModeOverride: vi.fn() };
  const ctx = {
    capabilities: {
      resolveProviders: (key: string) =>
        key === "@cinatra-ai/host:email-routing"
          ? [{ impl: routing }]
          : key === "@cinatra-ai/host:connector-access"
            ? openAccess
          : key === "email-send"
            ? providers.map((impl, index) => ({ packageName: `provider-${index}`, impl }))
            : [],
      registerProvider,
    },
    mcp: { registerTool: (registration: Record<string, unknown>) => void tools.push(registration) },
    authSession: { getActor: async () => actor && { ...actor, organizationId: "o1" } },
  };
  register(ctx as never);
  const tool = tools.find((t) => t.name === "email_sender_addresses_list");
  expect(tool).toBeDefined();
  return tool as unknown as Registered;
}

describe("email_sender_addresses_list", () => {
  it("is a read tool a flow step may call without a model, with an empty strict input", () => {
    const tool = registerWith([], { userId: "u1" });
    expect(tool.outward).toBe("none");
    expect(tool.passthroughStep).toBe("read");
    expect(tool.inputSchema.safeParse({}).success).toBe(true);
    expect(tool.inputSchema.safeParse({ userId: "u2" }).success).toBe(false);
  });

  it("register(ctx) offers tools only: it registers no capability provider (cinatra#7826)", () => {
    registerProvider.mockClear();
    registerWith([], { userId: "u1" });
    expect(registerProvider).not.toHaveBeenCalled();
  });

  it("is registered by register(ctx) only, not by the module road", () => {
    const names: string[] = [];
    registerEmailPrimitives({ registerTool: (name: string) => void names.push(name) });
    expect(names).not.toContain("email_sender_addresses_list");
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
    expect(await tool.handler({})).toEqual({
      items: [
        { id: "ada@example.com", title: "Ada <ada@example.com>", detail: "ada@example.com" },
        { id: "sales@example.com", title: "sales@example.com", detail: "sales@example.com" },
        { id: "ops@example.com", title: "Ops <ops@example.com>", detail: "ops@example.com" },
      ],
      total: 3,
    });
    expect(gmail).toHaveBeenCalledWith({ userId: "u1" });
    expect(other).toHaveBeenCalledWith({ userId: "u1" });
  });

  it("skips a provider that fails and drops rows without an address", async () => {
    const broken = vi.fn(async () => {
      throw new Error("down");
    });
    const odd = vi.fn(async () => [{ email: "" }, { nope: 1 } as unknown as Alias, { email: "a@example.com" }]);
    const tool = registerWith([provider("broken", broken), provider("odd", odd)], { userId: "u1" });
    expect(await tool.handler({})).toEqual({
      items: [{ id: "a@example.com", title: "a@example.com", detail: "a@example.com" }],
      total: 1,
    });
  });

  it("answers an empty list when no provider gives an address", async () => {
    const tool = registerWith([provider("plain")], { userId: "u1" });
    expect(await tool.handler({})).toEqual({ items: [], total: 0 });
  });

  it("refuses without an acting person and asks no provider", async () => {
    const list = vi.fn(async () => [{ email: "a@example.com" }]);
    const tool = registerWith([provider("gmail", list)], null);
    await expect(tool.handler({})).rejects.toThrow(/no acting person/);
    expect(list).not.toHaveBeenCalled();
  });
});
