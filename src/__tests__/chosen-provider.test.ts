// The facade uses the email provider an explicit connector id or a sender
// identity names; otherwise the one the host has chosen for the `email-send`
// capability: the assigned one, else the only one there is, and never the one
// that registered first (cinatra#5121). Every other case raises an error that
// tells the administrator what to do, and nothing is sent.
// Provider names below are made up. Each test goes through `register(ctx)`.

import { describe, it, expect, vi, beforeEach } from "vitest";

// `register.ts` and the facade import `server-only`, which throws outside a
// Next bundle.
vi.mock("server-only", () => ({}));

import { sendEmailThroughSystem, findReplyThroughSystem } from "../facade";
import { emailConnectorRegistry } from "../registry";
import { register } from "../register";

const ONE = "@example/email-provider-one";
const TWO = "@example/email-provider-two";
const GONE = "@example/email-provider-gone";

const PREFIX = "@cinatra-ai/email-connector:";
const AMBIGUOUS =
  `${PREFIX} several email providers are installed and none is chosen. ` +
  "An administrator must choose one email provider for this instance, or remove the others.";

const message = { to: ["a@example.com"], subject: "s", textBody: "t" };
const lookup = { recipientEmail: "a@example.com" };

/** Records which provider sent or looked for a reply. */
let used: string[];

function provider(packageName: string, connectorId = packageName) {
  return {
    packageName,
    impl: {
      definition: {
        connectorId,
        name: connectorId,
        slug: "s",
        description: "",
        settingsHref: "/settings",
      },
      send: vi.fn(async () => {
        used.push(`send:${packageName}`);
        return { providerId: connectorId, providerMessageId: "m-1", sentAt: "2026-01-01T00:00:00.000Z" };
      }),
      findReply: vi.fn(async () => {
        used.push(`reply:${packageName}`);
        return null;
      }),
      getStatus: vi.fn(async () => ({ status: "connected" as const })),
    },
  };
}

type ProviderRecord = { packageName: string; impl: unknown };
type Handler = (input: unknown) => Promise<unknown>;

/** A host that answers by its own rule: a valid assignment, else the only
 *  provider, else "ambiguous" or "none". The state is read on every call. */
function activate(state: {
  providers: ProviderRecord[];
  assigned?: string;
  /** An older host: its capabilities port has no `resolveChosenProvider`. */
  older?: boolean;
  /** An answer that does not fit the provider list. */
  answer?: unknown;
  /** Sender identities the host's routing knows, by id. */
  identities?: Record<string, string>;
}) {
  const tools = new Map<string, Handler>();
  const registered = new Map<string, { sendEmail: (m: unknown, opts: unknown) => Promise<unknown> }>();
  const saved: { routing: { connectorId: string; providerPackageName?: string } }[] = [];
  const resolveChosenProvider = vi.fn((_capability: string) => {
    if (state.answer) return state.answer;
    if (state.providers.length === 0) return { kind: "none" };
    if (state.providers.length === 1) {
      return { kind: "chosen", providerId: state.providers[0].packageName };
    }
    return state.providers.some((p) => p.packageName === state.assigned)
      ? { kind: "chosen", providerId: state.assigned }
      : { kind: "ambiguous" };
  });
  const routing = {
    resolveConnectorId: async (opts: { explicitConnectorId?: string; senderIdentityId?: string }) =>
      opts.explicitConnectorId ?? state.identities?.[opts.senderIdentityId ?? ""] ?? null,
    applyDevModeOverride: (m: unknown) => m,
    saveSentEmailObject: async (input: { routing: { connectorId: string; providerPackageName?: string } }) => {
      saved.push(input);
    },
  };
  register({
    capabilities: {
      resolveProviders: (capability: string) => {
        if (capability === "@cinatra-ai/host:email-routing") return [{ impl: routing }];
        return capability === "email-send" ? state.providers : [];
      },
      registerProvider: (capability: string, entry: { impl: never }) => {
        registered.set(capability, entry.impl);
      },
      ...(state.older ? {} : { resolveChosenProvider }),
    },
    mcp: { registerTool: (tool: { name: string; handler: Handler }) => tools.set(tool.name, tool.handler) },
    authSession: { getActor: async () => ({ userId: "u-1", organizationId: "o-1" }) },
  } as never);
  return {
    tool: tools.get("email_send")!,
    system: registered.get("email-system")!,
    resolveChosenProvider,
    saved,
  };
}

beforeEach(() => {
  used = [];
  emailConnectorRegistry._clearForTests();
});

describe("a call that names no connector and no sender uses the provider the host has chosen", () => {
  it("one provider: it sends, and the host was asked for the email-send capability", async () => {
    const { resolveChosenProvider } = activate({ providers: [provider(ONE)] });
    await sendEmailThroughSystem(message);
    expect(used).toEqual([`send:${ONE}`]);
    expect(resolveChosenProvider).toHaveBeenCalledWith("email-send");
  });

  it("several with an assignment: the assigned one is used on every road, not the first registered", async () => {
    const { tool, system, saved } = activate({ providers: [provider(ONE), provider(TWO)], assigned: TWO });
    await sendEmailThroughSystem(message);
    await findReplyThroughSystem(lookup);
    await tool(message);
    await system.sendEmail(message, { userId: "u-1" });
    expect(used).toEqual([`send:${TWO}`, `reply:${TWO}`, `send:${TWO}`, `send:${TWO}`]);
    expect(saved.map((s) => s.routing.connectorId)).toEqual([TWO, TWO, TWO]);
  });

  it("two packages that share a connector id: the assigned package sends, and the reply lookup reaches it", async () => {
    const state = { providers: [provider(ONE, "same"), provider(TWO, "same")], assigned: TWO };
    const { saved } = activate(state);
    await sendEmailThroughSystem(message);
    const { connectorId, providerPackageName } = saved[0].routing;
    expect({ connectorId, providerPackageName }).toEqual({ connectorId: "same", providerPackageName: TWO });

    // The assignment changes after the send; the lookup still asks the sender.
    state.assigned = ONE;
    await findReplyThroughSystem({ ...lookup, connectorId, providerPackageName });
    await findReplyThroughSystem({ ...lookup, providerPackageName });
    expect(used).toEqual([`send:${TWO}`, `reply:${TWO}`, `reply:${TWO}`]);
  });

  it("a changed assignment takes effect on the next call", async () => {
    const state = { providers: [provider(ONE), provider(TWO)], assigned: TWO };
    activate(state);
    await sendEmailThroughSystem(message);
    state.assigned = ONE;
    await sendEmailThroughSystem(message);
    expect(used).toEqual([`send:${TWO}`, `send:${ONE}`]);
  });

  it("several without an assignment: a clear error on every road, and nothing is sent", async () => {
    const { tool, system } = activate({ providers: [provider(ONE), provider(TWO)] });
    await expect(sendEmailThroughSystem(message)).rejects.toThrow(AMBIGUOUS);
    await expect(findReplyThroughSystem(lookup)).rejects.toThrow(AMBIGUOUS);
    await expect(tool(message)).rejects.toThrow(AMBIGUOUS);
    await expect(system.sendEmail(message, { userId: "u-1" })).rejects.toThrow(AMBIGUOUS);
    expect(used).toEqual([]);
  });

  it("an assignment to a provider that is gone, with several left: the same error, never the first", async () => {
    activate({ providers: [provider(ONE), provider(TWO)], assigned: GONE });
    await expect(sendEmailThroughSystem(message)).rejects.toThrow(AMBIGUOUS);
    expect(used).toEqual([]);
  });

  it("an assignment to a provider that is gone, with one left: the only one there is sends", async () => {
    activate({ providers: [provider(ONE)], assigned: GONE });
    await sendEmailThroughSystem(message);
    expect(used).toEqual([`send:${ONE}`]);
  });

  it("the host names a provider that is not in its list: an error that names it, nothing sent", async () => {
    activate({ providers: [provider(ONE)], answer: { kind: "chosen", providerId: GONE } });
    await expect(sendEmailThroughSystem(message)).rejects.toThrow(
      `${PREFIX} the chosen email provider "${GONE}" is not among the active ` +
        'providers of the "email-send" capability. ' +
        "An administrator must activate that provider extension again, or choose another email provider.",
    );
    expect(used).toEqual([]);
  });

  it("no provider: the error says to install one", async () => {
    activate({ providers: [] });
    await expect(sendEmailThroughSystem(message)).rejects.toThrow(
      `${PREFIX} no email provider is installed. ` +
        "An administrator must install and activate an email provider extension.",
    );
  });

  it("an older host without the method: the error says to update the host, and no provider is used", async () => {
    activate({ providers: [provider(ONE)], older: true });
    await expect(sendEmailThroughSystem(message)).rejects.toThrow(
      `${PREFIX} cannot tell which email provider is chosen: this host is too old ` +
        "(it does not offer resolveChosenProvider, SDK ABI 2.6.0). " +
        "An administrator must update the host to a version that offers it.",
    );
    expect(used).toEqual([]);
  });

  it("the chosen provider has the wrong shape: the error names what is missing, no other provider is used", async () => {
    const broken = { packageName: TWO, impl: { definition: { connectorId: "two", name: "Two" }, send: vi.fn() } };
    activate({ providers: [provider(ONE), broken], assigned: TWO });
    await expect(sendEmailThroughSystem(message)).rejects.toThrow(
      `${PREFIX} the chosen email provider "${TWO}" does not implement the ` +
        "email provider contract (missing: findReply, getStatus). " +
        "An administrator must update that provider extension or choose another email provider.",
    );
    expect(used).toEqual([]);
  });
});

describe("a call that names a connector or a sender identity uses that one", () => {
  it("several providers and no assignment: the named connector sends, and the host is not asked", async () => {
    const { tool, resolveChosenProvider } = activate({ providers: [provider(ONE), provider(TWO)] });
    await tool({ ...message, connectorId: TWO });
    await findReplyThroughSystem({ ...lookup, connectorId: TWO });
    expect(used).toEqual([`send:${TWO}`, `reply:${TWO}`]);
    expect(resolveChosenProvider).not.toHaveBeenCalled();
  });

  it("a sender identity decides over the assigned provider", async () => {
    const { tool, resolveChosenProvider } = activate({
      providers: [provider(ONE), provider(TWO)],
      assigned: ONE,
      identities: { "identity-1": TWO },
    });
    await tool({ ...message, senderIdentityId: "identity-1" });
    await findReplyThroughSystem({ ...lookup, senderIdentityId: "identity-1" });
    expect(used).toEqual([`send:${TWO}`, `reply:${TWO}`]);
    expect(resolveChosenProvider).not.toHaveBeenCalled();
  });

  it("an older host: the named connector and the sender identity send as before", async () => {
    activate({
      providers: [provider(ONE), provider(TWO)],
      older: true,
      identities: { "identity-1": TWO },
    });
    await sendEmailThroughSystem(message, { connectorId: TWO });
    await sendEmailThroughSystem(message, { senderIdentityId: "identity-1" });
    expect(used).toEqual([`send:${TWO}`, `send:${TWO}`]);
  });
});

describe("a reply lookup asks the provider that sent, or no provider", () => {
  const shared = () => [provider(ONE, "same"), provider(TWO, "same")];

  it("a shared connector id without the provider package is refused: no mailbox is asked", async () => {
    activate({ providers: shared(), assigned: TWO, identities: { "identity-1": "same" } });
    const refusal =
      `${PREFIX} several email providers share the connector id "same" and the reply lookup ` +
      "does not say which one sent. Pass the provider package that sent, or keep only one of them active.";
    await expect(findReplyThroughSystem({ ...lookup, connectorId: "same" })).rejects.toThrow(refusal);
    await expect(findReplyThroughSystem({ ...lookup, senderIdentityId: "identity-1" })).rejects.toThrow(refusal);
    expect(used).toEqual([]);
  });

  it("a send by a shared connector id records the package that did send", async () => {
    const { saved } = activate({ providers: shared(), assigned: TWO });
    await sendEmailThroughSystem(message, { connectorId: "same" });
    const { providerPackageName } = saved[0].routing;
    await findReplyThroughSystem({ ...lookup, connectorId: "same", providerPackageName });
    expect(used).toEqual([`send:${providerPackageName}`, `reply:${providerPackageName}`]);
  });

  it("the provider that sent is no longer active: refused, the other one is not asked", async () => {
    activate({ providers: [provider(ONE, "same")] });
    await expect(
      findReplyThroughSystem({ ...lookup, connectorId: "same", providerPackageName: GONE }),
    ).rejects.toThrow(
      `${PREFIX} the email provider "${GONE}" that sent is not among the active providers of the ` +
        '"email-send" capability. An administrator must activate that provider extension again.',
    );
    expect(used).toEqual([]);
  });

  it("a provider package and a connector id that do not belong together are refused", async () => {
    activate({ providers: [provider(ONE), provider(TWO)] });
    await expect(
      findReplyThroughSystem({ ...lookup, connectorId: ONE, providerPackageName: TWO }),
    ).rejects.toThrow(`${PREFIX} the email provider "${TWO}" does not have the connector id "${ONE}".`);
    expect(used).toEqual([]);
  });
});

describe("an older build of this package in the same process", () => {
  const OLD_SLOT = Symbol.for("@cinatra-ai/email-connector:facade-deps/v1");
  const slots = globalThis as unknown as Record<symbol, unknown>;

  it("each build keeps its own facade dependency slot (the provider registry stays shared)", async () => {
    const before = slots[OLD_SLOT];
    const old = { resolveConnectorId: async () => "old", applyDevModeOverride: (m: unknown) => m };
    try {
      slots[OLD_SLOT] = old;
      activate({ providers: [provider(ONE)] });
      expect(slots[OLD_SLOT]).toBe(old);

      // The older build starts again after this one.
      slots[OLD_SLOT] = { ...old };
      await sendEmailThroughSystem(message);
      expect(used).toEqual([`send:${ONE}`]);
    } finally {
      slots[OLD_SLOT] = before;
    }
  });
});
