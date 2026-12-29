import { describe, it, expect, vi } from "vitest";
import { z } from "zod";

// `mcp/module.ts`, `register.ts` and the facade import `server-only`, which
// throws outside a Next bundle.
vi.mock("server-only", () => ({}));
// The facade is not under test: registration only wires it.
vi.mock("../facade", () => ({
  configureEmailSystem: vi.fn(),
  sendEmailThroughSystem: vi.fn(),
}));

import { registerEmailPrimitives } from "../mcp/module";
import { register } from "../register";

// cinatra#3745 and cinatra#4860: `email_send` declares `outward` with the
// approved item as its subject and a `bind`: on an agent run the call names only
// the item, and the host fills `to` and `subject` from the publish card's list
// row over `recipients`, `fromEmail` from the card's text row over
// `senderEmail`, and `textBody` from the item's pinned revision text. The
// reference the card does not show comes from the step input `belongsTo`.
// Both registration paths must carry exactly this declaration.
const EXPECTED_OUTWARD = {
  subject: { artifactId: "artifactId", representationRevisionId: "representationRevisionId" },
  bind: {
    fromRow: {
      to: { input: "recipients", field: "email", key: "artifactId" },
      subject: { input: "recipients", field: "subject", key: "artifactId" },
      fromEmail: { input: "senderEmail" },
    },
    revisionText: "textBody",
    belongsTo: { input: "belongsTo" },
  },
};

type Registered = { outward: unknown; inputSchema: z.ZodType };

function staticRegistration(): Registered {
  const configs = new Map<string, Record<string, unknown>>();
  registerEmailPrimitives({
    registerTool(name: string, config: Record<string, unknown>) {
      configs.set(name, config);
    },
  });
  expect([...configs.keys()]).toEqual(["email_send"]);
  return configs.get("email_send") as unknown as Registered;
}

function ctxRegistration(): Registered {
  const tools: Array<Record<string, unknown>> = [];
  const routing = { resolveConnectorId: vi.fn(), applyDevModeOverride: vi.fn() };
  const ctx = {
    capabilities: {
      resolveProviders: (key: string) => (key === "@cinatra-ai/host:email-routing" ? [{ impl: routing }] : []),
      registerProvider: vi.fn(),
    },
    mcp: {
      registerTool: (registration: Record<string, unknown>) => {
        tools.push(registration);
      },
    },
    authSession: { getActor: async () => null },
  };
  register(ctx as never);
  expect(tools.map((t) => t.name)).toEqual(["email_sender_addresses_list", "email_replies_check", "email_send"]);
  return tools.find((t) => t.name === "email_send") as unknown as Registered;
}

const isPlain = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && [Object.prototype, null].includes(Object.getPrototypeOf(v));

// The rules the host's reader of `outward.bind` applies (cinatra#4860), stated
// here by value: only `subject` and `bind`; a subject of two non-empty names;
// a bind of only `fromRow`, `revisionText` and `belongsTo`, which is exactly
// `{input}` and always binds the argument of its own name (cinatra#6809); at most 16 bound arguments, each
// a non-empty name of at most 256 characters, not a subject field, not
// `__proto__`, `constructor` or `prototype`, and not named twice; each source
// exactly `{input}` (a text row) or `{input, field, key}` (a list row) of
// non-empty names: a list source names its key, the record field that holds
// the item's artifact id, which is not `__proto__`, `constructor` or
// `prototype`, and every source over one input names the same key.
function expectReadableBind(outward: unknown): void {
  expect(isPlain(outward)).toBe(true);
  const o = outward as Record<string, unknown>;
  expect(Reflect.ownKeys(o).sort()).toEqual(["bind", "subject"]);
  const subject = o.subject as Record<string, unknown>;
  expect(isPlain(subject)).toBe(true);
  const subjectFields = [subject.artifactId, subject.representationRevisionId];
  for (const f of subjectFields) expect(typeof f === "string" && f.length > 0).toBe(true);
  const bind = o.bind as Record<string, unknown>;
  expect(isPlain(bind)).toBe(true);
  expect(Reflect.ownKeys(bind).every((k) => k === "fromRow" || k === "revisionText" || k === "belongsTo")).toBe(true);
  const fromRow = bind.fromRow as Record<string, unknown>;
  expect(isPlain(fromRow)).toBe(true);
  const bound = [...Reflect.ownKeys(fromRow), bind.revisionText, "belongsTo"];
  expect(bind.belongsTo).toEqual({ input: expect.stringMatching(/^.{1,256}$/) });
  expect(bound.length).toBeLessThanOrEqual(16);
  expect(new Set(bound).size).toBe(bound.length);
  for (const name of bound) {
    expect(typeof name === "string" && name.length > 0 && name.length <= 256).toBe(true);
    expect(["__proto__", "constructor", "prototype", ...subjectFields]).not.toContain(name);
  }
  for (const source of Object.values(fromRow)) {
    expect(isPlain(source)).toBe(true);
    const keys = Reflect.ownKeys(source as object).sort();
    expect([["input"], ["field", "input", "key"]]).toContainEqual(keys);
    for (const k of keys) {
      const v = (source as Record<string, unknown>)[k as string];
      expect(typeof v === "string" && v.length > 0 && v.length <= 256).toBe(true);
    }
  }
  // A list source names its key; sources over one input name the same key.
  const keyOfInput = new Map<unknown, unknown>();
  for (const source of Object.values(fromRow) as Array<Record<string, unknown>>) {
    if (!("field" in source)) continue;
    expect(["__proto__", "constructor", "prototype"]).not.toContain(source.key);
    if (keyOfInput.has(source.input)) expect(source.key).toBe(keyOfInput.get(source.input));
    keyOfInput.set(source.input, source.key);
  }
}

describe("register(ctx) registers email_send as one plain tool object", () => {
  it("carries exactly name, description, inputSchema, outward and handler, with the outward block as declared", () => {
    const registered = ctxRegistration() as unknown as Record<string, unknown>;
    expect(Reflect.ownKeys(registered).sort()).toEqual(["description", "handler", "inputSchema", "name", "outward"]);
    expect(registered.name).toBe("email_send");
    expect(registered.outward).toStrictEqual(EXPECTED_OUTWARD);
    expect(typeof registered.handler).toBe("function");
  });
});

describe("email_send declares the approved item and the values the host fills (cinatra#4860)", () => {
  for (const [path, read] of [
    ["the host-static module", staticRegistration],
    ["register(ctx)", ctxRegistration],
  ] as const) {
    it(`${path} registers email_send with the bound outward declaration`, () => {
      const registered = read();
      expect(registered.outward).toEqual(EXPECTED_OUTWARD);
      expectReadableBind(registered.outward);
    });

    it(`${path}: the schema takes an agent run's call that names only the item`, () => {
      const registered = read();
      const call = { artifactId: "a-1", representationRevisionId: "r-1" };
      expect(registered.inputSchema.safeParse(call).success).toBe(true);
      // The bound arguments are described, not required.
      const json = z.toJSONSchema(registered.inputSchema) as {
        properties: Record<string, unknown>;
        required?: string[];
      };
      for (const name of ["artifactId", "representationRevisionId", "to", "subject", "textBody", "fromEmail"]) {
        expect(Object.keys(json.properties)).toContain(name);
        expect(json.required ?? []).not.toContain(name);
      }
    });

    it(`${path}: the schema takes the filled call, with one recipient as text`, () => {
      const registered = read();
      const filled = {
        artifactId: "a-1",
        representationRevisionId: "r-1",
        to: "ada@example.com",
        subject: "Hello",
        textBody: "Body",
        fromEmail: "me@example.com",
      };
      expect(registered.inputSchema.safeParse(filled).success).toBe(true);
    });
  }
});
