import "server-only";

// ---------------------------------------------------------------------------
// @cinatra-ai/email-connector — provider-agnostic transport facade.
//
// The facade is the single chokepoint every outbound email goes through:
//
//   caller → sendEmailThroughSystem(msg, opts)
//     → resolve provider (routing chain, else the chosen provider)
//     → apply dev-mode override (lifted from connector-gmail to here)
//     → delegate to provider.send(msg, opts)
//     → return receipt
//
// The routing rule: what the host's routing chain names (explicit
// `connectorId`, else a sender identity: the one the call names, the user's,
// the org's), else the provider chosen for this instance (the assigned one,
// else the only one there is). No provider is used because it registered
// first: with several providers and no choice the call is refused with an error
// that tells the administrator what to do. A connector registered directly
// (`registerEmailConnector`) is not an `email-send` provider of the host, so
// the routing chain reaches it by its id only.
//
// Dev-mode override centralization: the facade owns recipient rewriting so
// every provider receives the same sanitized message before send. This prevents
// per-connector drift and keeps provider packages focused on transport.
// ---------------------------------------------------------------------------

import type {
  EmailConnector,
  EmailReplyMatch,
  EmailSendReceipt,
  EmailSystemMessage,
} from "./contract";
import { emailConnectorRegistry } from "./registry";
import { EMAIL_PROVIDER_ERRORS, type EmailProviderEntry } from "./chosen-provider";

// ---------------------------------------------------------------------------
// Host-side persistence hooks (DI — host injects via configureEmailSystem)
// ---------------------------------------------------------------------------

/**
 * Soft-provenance correlation forwarded opaquely from the caller through the
 * facade to the host's sent-email object writer (cinatra#1456). The facade
 * never interprets these ids — it only threads them from `sendEmailThroughSystem`
 * opts into `saveSentEmailObject`. Structural match of the host SDK's
 * `EmailTransportCorrelation`; kept local so this provider-neutral facade takes
 * no value dependency on the host contract package.
 *
 * The facade forwards this envelope VERBATIM (never field-by-field), so an id
 * the host contract adds is threaded even before this local mirror learns of it.
 * The fields are enumerated here anyway so the facade's PUBLIC type contract
 * ADMITS them — a TypeScript caller can pass every correlation id without a cast,
 * and a future defensive narrowing of the forward can never silently drop one
 * (cinatra#1947 crash reconciliation depends on submissionId + draftId reaching
 * persistence; a dropped field there makes a crashed send unconfirmable).
 */
export interface EmailTransportCorrelation {
  /** Campaign this send belongs to (soft provenance). */
  campaignId?: string;
  /** Provider-native contact id — connector-scoped by the record's connectorId. */
  contactId?: string;
  /** Campaign run-scope id (the fan-out identity frame). */
  runId?: string;
  /**
   * The run-scoped test-delivery send submission id (cinatra#1625) — the trusted
   * per-gate-resume WayFlow task id the `email_test_delivery_run_send` primitive
   * threads through so a crashed-claim reconciliation (cinatra#1947) can query the
   * outbound correlation store for THIS submission. Soft provenance; absent on
   * every non-test-delivery send.
   */
  submissionId?: string;
  /**
   * The specific draft id this sent-email object materializes (cinatra#1625).
   * Paired with `submissionId` so reconciliation can confirm EVERY expected draft
   * of a multi-draft test send was delivered (else `previous_send_unknown`).
   */
  draftId?: string;
}

/**
 * Host-side persistence + routing dependencies. The facade is provider-
 * neutral; it knows NOTHING about which DB shape stores email events or
 * which routing policy resolves sender identity → connector. Host wires
 * concrete impls at boot via `configureEmailSystem`.
 */
export interface EmailSystemDeps {
  /** Resolve which registered connector to use for this send. Returns null
   *  when no explicit/identity routing step resolves — the facade then asks
   *  for the chosen provider (`resolveChosenConnector`). */
  resolveConnectorId: (opts: {
    explicitConnectorId?: string;
    senderIdentityId?: string;
    userId?: string;
    orgId?: string;
  }) => Promise<string | null>;

  /** The provider chosen for this instance, for a call the routing chain does
   *  not decide. Throws an error that tells the administrator what to do when
   *  there is none (see `./chosen-provider`). */
  resolveChosenConnector: () => EmailConnector;

  /**
   * Dev-mode override: if dev mode is enabled, rewrite to/cc/bcc to the
   * override recipient before any provider call. The host reads
   * `email-system-development` from its connector_config store.
   */
  applyDevModeOverride: (msg: EmailSystemMessage) => EmailSystemMessage;

  /**
   * OPTIONAL: after a successful provider.send(), persist a
   * `@cinatra-ai/email:sent-email` object as the semantic record. The
   * facade calls this best-effort; failure logs a warning but does NOT
   * fail the send (the email was already delivered). Host wires this to
   * objectsClient.save({ typeHint: "@cinatra-ai/email:sent-email", rawData })
   * with optional idempotencyKey for dedupe.
   */
  saveSentEmailObject?: (input: {
    msg: EmailSystemMessage;
    receipt: EmailSendReceipt;
    routing: {
      connectorId: string;
      /**
       * The package the sending provider registered under. Two providers may
       * share a connector id; this names the one that sent, and a reply lookup
       * takes it back (`findReplyThroughSystem`). Absent for a connector
       * registered directly.
       */
      providerPackageName?: string;
      senderIdentityId?: string;
      userId?: string;
      orgId?: string;
    };
    /**
     * cinatra#1456: campaign / contact / run correlation the caller carried on
     * the send. Forwarded verbatim to the host writer so a campaign send lands a
     * fully-correlated sent-email record. Optional + additive.
     */
    correlation?: EmailTransportCorrelation;
  }) => Promise<void>;

  /**
   * OPTIONAL (transport-registration cutover): lazy source of connectors that self-registered behind the
   * `email-send` capability (a provider extension's serverEntry doing
   * `ctx.capabilities.registerProvider("email-send", …)`). Forwarded to the
   * registry's external resolver so BOTH read paths (get-by-id and listAll)
   * merge capability providers — neither the facade nor the host imports a
   * provider package, and a capability teardown is reflected immediately.
   */
  resolveConnectorProviders?: () => readonly EmailConnector[];

  /**
   * OPTIONAL: the same live providers with the package each registered under,
   * read to record which provider sent and to reach it again.
   */
  resolveProviderEntries?: () => readonly EmailProviderEntry[];
}

// CROSS-COMPILATION SINGLETON: same hazard as emailConnectorRegistry —
// Next.js 16 produces SEPARATE bundler compilations for instrumentation,
// route handlers, RSC, etc. Each compilation gets its own copy of this
// module file, so a plain module-level `let _deps` produces a DIFFERENT
// per-compilation slot. configureEmailSystem(deps) runs in instrumentation
// and writes ITS _deps; getDeps() runs in route handlers and reads its own
// _deps that's still null → "email system not configured" on every send.
// Anchoring the deps slot on globalThis via a namespaced+versioned
// Symbol.for() key makes the configuration visible across every
// compilation in the same Node process.
// The version moves with the shape of `EmailSystemDeps`: v2 also asks for the
// chosen provider. Two builds of this package in one process then keep their
// own slot.
const EMAIL_SYSTEM_DEPS_KEY = Symbol.for(
  "@cinatra-ai/email-connector:facade-deps/v2",
);
type DepsHolder = { [k: symbol]: EmailSystemDeps | null | undefined };
const _depsHolder = globalThis as unknown as DepsHolder;
function _readDeps(): EmailSystemDeps | null {
  return _depsHolder[EMAIL_SYSTEM_DEPS_KEY] ?? null;
}
function _writeDeps(deps: EmailSystemDeps | null): void {
  _depsHolder[EMAIL_SYSTEM_DEPS_KEY] = deps;
}

/**
 * Wire host-side persistence + routing into the facade. Called once at
 * boot from `src/lib/register-email-providers.ts`.
 */
export function configureEmailSystem(deps: EmailSystemDeps): void {
  _writeDeps(deps);
  // Forward the optional capability-provider resolver to the registry so both
  // read paths merge capability-registered connectors lazily (blog model).
  emailConnectorRegistry.setExternalResolver(deps.resolveConnectorProviders ?? null);
}

function getDeps(): EmailSystemDeps {
  const deps = _readDeps();
  if (!deps) {
    throw new Error(
      "@cinatra-ai/email-connector: email system not configured. " +
        "Call configureEmailSystem(deps) at boot (typically from " +
        "src/lib/register-email-providers.ts).",
    );
  }
  return deps;
}

function getProvider(id: string): EmailConnector {
  const connector = emailConnectorRegistry.get(id);
  if (!connector) {
    const known = emailConnectorRegistry
      .listAll()
      .map((c) => c.definition.connectorId)
      .join(", ");
    throw new Error(
      `@cinatra-ai/email-connector: no email connector registered for id "${id}". ` +
        `Registered: [${known || "<none>"}]. ` +
        `Add a registerEmailConnector(...) call in src/lib/register-email-providers.ts.`,
    );
  }
  return connector;
}

type RoutingInput = {
  connectorId?: string;
  senderIdentityId?: string;
  userId?: string;
  orgId?: string;
};

/** The live providers with their packages. A broken provider source gives none,
 *  as in the registry: it must not take down a direct registration. */
function providerEntries(): readonly EmailProviderEntry[] {
  const resolve = getDeps().resolveProviderEntries;
  if (!resolve) return [];
  try {
    return resolve();
  } catch {
    return [];
  }
}

/** The connector id the host's routing chain names, or null. */
function routedConnectorId(opts: RoutingInput): Promise<string | null> {
  return getDeps().resolveConnectorId({
    explicitConnectorId: opts.connectorId,
    senderIdentityId: opts.senderIdentityId,
    userId: opts.userId,
    orgId: opts.orgId,
  });
}

/** The connector the routing chain names, else the one chosen for this instance. */
async function resolveConnector(opts: RoutingInput): Promise<EmailConnector> {
  const routedId = await routedConnectorId(opts);
  return routedId == null ? getDeps().resolveChosenConnector() : getProvider(routedId);
}

/**
 * The connector to ask for a reply. The provider package that sent decides,
 * when the call names it. Without it the routing rule of a send applies, except
 * that an id shared by several providers is refused: the lookup would read a
 * mailbox that may not be the one that sent.
 */
async function resolveReplyConnector(
  opts: RoutingInput & { providerPackageName?: string },
): Promise<EmailConnector> {
  const deps = getDeps();
  const entries = providerEntries();
  const sender = opts.providerPackageName;
  if (sender) {
    const entry = entries.find((e) => e.packageName === sender);
    if (!entry) throw new Error(EMAIL_PROVIDER_ERRORS.senderNotActive(sender));
    if (opts.connectorId && entry.connector.definition.connectorId !== opts.connectorId) {
      throw new Error(EMAIL_PROVIDER_ERRORS.senderIdMismatch(sender, opts.connectorId));
    }
    return entry.connector;
  }
  const routedId = await routedConnectorId(opts);
  if (routedId == null) return deps.resolveChosenConnector();
  const connector = getProvider(routedId);
  const sharing = entries.filter((e) => e.connector.definition.connectorId === routedId);
  // A direct registration wins its id in the registry, so it is not one of them.
  if (sharing.length > 1 && sharing.some((e) => e.connector === connector)) {
    throw new Error(EMAIL_PROVIDER_ERRORS.sharedConnectorId(routedId));
  }
  return connector;
}

// ---------------------------------------------------------------------------
// Public facade
// ---------------------------------------------------------------------------

/**
 * Send an email through the registered transport for the resolved
 * connector. Provider-agnostic — caller passes a generic
 * `EmailSystemMessage`; the facade picks the connector by the routing rule
 * above + applies dev-mode override + delegates.
 *
 * Throws if (a) no email provider is installed, (b) the routing rule
 * cannot resolve to one provider, (c) the provider's `send`
 * throws (dev-mode-misconfig / network / auth — provider-specific), (d)
 * `requireFromHonoured` is set, the message names a `fromEmail` and the
 * resolved provider does not declare `supportsCustomFrom: true`: such a
 * provider would send from its own address instead. Nothing is sent then.
 * Whether the address is one the acting person may send from is the
 * provider's check (Gmail: the person's connected account or one of its
 * verified send-as addresses); it refuses any other.
 */
export async function sendEmailThroughSystem(
  msg: EmailSystemMessage,
  opts?: {
    connectorId?: string;
    senderIdentityId?: string;
    userId?: string;
    orgId?: string;
    /**
     * Soft-provenance correlation (campaign / contact / run — cinatra#1456; plus
     * the test-delivery submissionId / draftId — cinatra#1625/#1947), forwarded
     * VERBATIM to the host's sent-email object writer. The facade does not
     * interpret it.
     */
    correlation?: EmailTransportCorrelation;
    /**
     * Refuse, with nothing sent, a message whose `fromEmail` the resolved
     * provider cannot honour (`email_send` sets it when a call names a sender).
     */
    requireFromHonoured?: boolean;
  },
): Promise<EmailSendReceipt> {
  const deps = getDeps();
  const connector = await resolveConnector({
    connectorId: opts?.connectorId,
    senderIdentityId: opts?.senderIdentityId,
    userId: opts?.userId,
    orgId: opts?.orgId,
  });
  const connectorId = connector.definition.connectorId;
  const providerPackageName = providerEntries().find((e) => e.connector === connector)?.packageName;
  if (
    opts?.requireFromHonoured === true &&
    typeof msg.fromEmail === "string" &&
    msg.fromEmail.trim().length > 0 &&
    connector.definition.supportsCustomFrom !== true
  ) {
    throw new Error(
      `@cinatra-ai/email-connector: no email was sent: ${connector.definition.name} cannot send from ` +
        `${msg.fromEmail}. Connect a mailbox that sends from that address.`,
    );
  }
  const msgWithOverride = deps.applyDevModeOverride(msg);
  const receipt = await connector.send(msgWithOverride, { userId: opts?.userId });

  // Best-effort sent-email object write. The send already succeeded;
  // failure here is logged but never thrown.
  if (deps.saveSentEmailObject) {
    void deps.saveSentEmailObject({
      msg: msgWithOverride,
      receipt,
      routing: {
        connectorId,
        ...(providerPackageName ? { providerPackageName } : {}),
        senderIdentityId: opts?.senderIdentityId,
        userId: opts?.userId,
        orgId: opts?.orgId,
      },
      // Thread correlation through to the host writer (cinatra#1456). Present
      // only when the caller supplied it (campaign sends); absent for plain
      // MCP / platform sends.
      ...(opts?.correlation ? { correlation: opts.correlation } : {}),
    }).catch((err) => {
      console.warn(
        `[email-connector] sent-email object write failed (send succeeded): ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  return receipt;
}

/**
 * Look for a reply on the given thread for the given recipient. Pass the
 * `providerPackageName` the send recorded to reach the provider that sent;
 * without it the routing rule of `sendEmailThroughSystem` applies, and a
 * connector id that several providers share is refused.
 */
export async function findReplyThroughSystem(opts: {
  providerThreadId?: string;
  recipientEmail: string;
  sentAfter?: string;
  connectorId?: string;
  providerPackageName?: string;
  senderIdentityId?: string;
  userId?: string;
  orgId?: string;
}): Promise<EmailReplyMatch | null> {
  const connector = await resolveReplyConnector(opts);
  return connector.findReply({
    providerThreadId: opts.providerThreadId,
    recipientEmail: opts.recipientEmail,
    sentAfter: opts.sentAfter,
    userId: opts.userId,
  });
}
