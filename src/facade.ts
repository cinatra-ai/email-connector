import "server-only";

// ---------------------------------------------------------------------------
// @cinatra-ai/email-connector — provider-agnostic transport facade.
//
// The facade is the single chokepoint every outbound email goes through:
//
//   caller → sendEmailThroughSystem(msg, opts)
//     → resolve provider via routing chain
//     → apply dev-mode override (lifted from connector-gmail to here)
//     → delegate to provider.send(msg, opts)
//     → return receipt
//
// Only a connector that the person may use sends (./usable-connectors.ts).
// Without a connector or sender identity, send through the one connected
// mailbox that offers the person's sender address. Otherwise ask the host,
// then fall back to the first of them.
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
import { askProvider, EmailNotSentError, type ProviderCall } from "./not-sent";
import { offeringMailboxes } from "./offered-sender";
import { emailConnectorRegistry } from "./registry";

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
   *  when no explicit/identity routing step resolves — the facade then falls
   *  back to the FIRST connector the person may use (the fallback step lives
   *  here, not host-side, so the host names no provider). */
  resolveConnectorId: (opts: {
    explicitConnectorId?: string;
    senderIdentityId?: string;
    userId?: string;
    orgId?: string;
  }) => Promise<string | null>;

  /** The connectors among these that the person may use. Throws without an answer. */
  usableConnectors: (
    connectors: readonly EmailConnector[],
    person: { userId?: string; orgId?: string },
  ) => Promise<readonly EmailConnector[]>;

  /**
   * Dev-mode override: if dev mode is enabled, rewrite to/cc/bcc to the
   * override recipient before the provider sends. The host reads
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
const EMAIL_SYSTEM_DEPS_KEY = Symbol.for(
  "@cinatra-ai/email-connector:facade-deps/v1",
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
    throw new EmailNotSentError(
      "@cinatra-ai/email-connector: email system not configured. " +
        "Call configureEmailSystem(deps) at boot (typically from " +
        "src/lib/register-email-providers.ts).",
    );
  }
  return deps;
}

/** Routing-chain fallback: the FIRST registered connector. */
function firstRegisteredConnectorId(): string {
  const first = emailConnectorRegistry.listAll()[0];
  if (!first) {
    throw new EmailNotSentError(
      "@cinatra-ai/email-connector: no email connector is registered. " +
        "A provider extension registers one behind the `email-send` capability " +
        "from its serverEntry (or via registerEmailConnector at boot).",
    );
  }
  return first.definition.connectorId;
}

function getProvider(id: string): EmailConnector {
  const connector = emailConnectorRegistry.get(id);
  if (!connector) {
    const known = emailConnectorRegistry
      .listAll()
      .map((c) => c.definition.connectorId)
      .join(", ");
    throw new EmailNotSentError(
      `@cinatra-ai/email-connector: no email connector registered for id "${id}". ` +
        `Registered: [${known || "<none>"}]. ` +
        `Add a registerEmailConnector(...) call in src/lib/register-email-providers.ts.`,
    );
  }
  return connector;
}

// ---------------------------------------------------------------------------
// Public facade
// ---------------------------------------------------------------------------

export type EmailSendResult = Omit<EmailSendReceipt, "providerMessageId"> & {
  sent: true;
  providerMessageId?: string;
};

function receiptText(receipt: unknown, key: keyof EmailSendReceipt): string | undefined {
  if (typeof receipt !== "object" || receipt === null) return undefined;
  try {
    const value = (receipt as EmailSendReceipt)[key];
    return typeof value === "string" && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

function errorText(error: unknown): string {
  try {
    return String(error instanceof Error ? error.message : error);
  } catch {
    return "unknown error";
  }
}

function warn(message: string): void {
  try {
    console.warn(message);
  } catch {
    // A failed log must not undo a successful send.
  }
}

/**
 * Send an email through the registered transport for the resolved
 * connector. Provider-agnostic — caller passes a generic
 * `EmailSystemMessage`; the facade picks the connector via routing chain
 * + applies dev-mode override + delegates.
 *
 * Throws if (a) no email connector is registered or the person may use none
 * of them, (b) routing chain cannot resolve to a registered provider that the
 * person may use, (c) the provider's `send`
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
    /**
     * Refuse, with nothing sent, a message that answers inside a conversation
     * when the resolved provider is not a person's mailbox (`email_send` sets
     * it when a call gives one of the conversation fields).
     */
    requireConversationHonoured?: boolean;
  },
  /** Noted when the provider call fails; `email_send` reads it. */
  providerCall: ProviderCall = { failed: false },
): Promise<EmailSendResult> {
  const deps = getDeps();
  const registered = emailConnectorRegistry.listAll();
  const usable = await deps.usableConnectors(registered, { userId: opts?.userId, orgId: opts?.orgId });
  if (registered.length > 0 && usable.length === 0) {
    throw new EmailNotSentError(
      "@cinatra-ai/email-connector: no email was sent: this person may use none of the installed email " +
        "connectors. An administrator can give access.",
    );
  }
  let owner: EmailConnector | null = null;
  if (
    opts?.userId?.trim() && msg.fromEmail?.trim() &&
    opts.connectorId === undefined && opts.senderIdentityId === undefined
  ) {
    const offering = await offeringMailboxes(
      () => {
        emailConnectorRegistry.listAllOrThrow();
        return usable;
      },
      msg.fromEmail,
      opts.userId,
    );
    if (offering?.length === 1) owner = offering[0];
  }
  const connectorId =
    owner?.definition.connectorId ??
    (await deps.resolveConnectorId({
      explicitConnectorId: opts?.connectorId,
      senderIdentityId: opts?.senderIdentityId,
      userId: opts?.userId,
      orgId: opts?.orgId,
    })) ?? usable[0]?.definition.connectorId ?? firstRegisteredConnectorId();
  const connector = owner ?? usable.find(({ definition }) => definition.connectorId === connectorId);
  if (!connector) {
    throw new EmailNotSentError(
      `@cinatra-ai/email-connector: no email was sent: this person may not use ` +
        `${getProvider(connectorId).definition.name}. An administrator can give access.`,
    );
  }
  if (
    opts?.requireFromHonoured === true &&
    typeof msg.fromEmail === "string" &&
    msg.fromEmail.trim().length > 0 &&
    connector.definition.supportsCustomFrom !== true
  ) {
    throw new EmailNotSentError(
      `@cinatra-ai/email-connector: no email was sent: ${connector.definition.name} cannot send from ` +
        `${msg.fromEmail}. Connect a mailbox that sends from that address.`,
    );
  }
  if (opts?.requireConversationHonoured === true && connector.definition.connectionScope !== "user") {
    throw new EmailNotSentError(
      `@cinatra-ai/email-connector: no email was sent: ${connector.definition.name} cannot answer inside a ` +
        "conversation. Send from a mailbox, or leave out providerThreadId, inReplyTo and references.",
    );
  }
  const msgWithOverride = deps.applyDevModeOverride(msg);
  const { name } = connector.definition;
  const label = typeof name === "string" && !/[@\r\n]/.test(name) ? name : "Provider";
  const save = deps.saveSentEmailObject?.bind(deps);
  const routing = {
    connectorId,
    senderIdentityId: opts?.senderIdentityId,
    userId: opts?.userId,
    orgId: opts?.orgId,
  };
  const correlation = opts?.correlation;
  const raw = await askProvider(providerCall, () => connector.send(msgWithOverride, { userId: routing.userId }));

  const receipt: Omit<EmailSendResult, "sent"> = {
    providerId: receiptText(raw, "providerId") ?? connectorId,
    sentAt: receiptText(raw, "sentAt") ?? new Date().toISOString(),
  };
  for (const key of ["providerMessageId", "providerThreadId", "internetMessageId"] as const) {
    const value = receiptText(raw, key);
    if (value) receipt[key] = value;
  }
  const answer = { sent: true as const, ...receipt };

  const { providerMessageId } = receipt;
  if (!providerMessageId) {
    warn(`[email-connector] no record of a sent email: ${label} named no message id (send succeeded)`);
  } else if (save) {
    void Promise.resolve().then(() => {
      return save({
        msg: msgWithOverride,
        receipt: { ...receipt, providerMessageId },
        routing,
        ...(correlation ? { correlation } : {}),
      });
    }).catch((error) => {
      warn(`[email-connector] sent-email object write failed (send succeeded): ${errorText(error)}`);
    });
  }

  return answer;
}

/**
 * Look for a reply using host routing, then the first registered connector.
 */
export async function findReplyThroughSystem(opts: {
  providerThreadId?: string;
  recipientEmail: string;
  sentAfter?: string;
  connectorId?: string;
  senderIdentityId?: string;
  userId?: string;
  orgId?: string;
}): Promise<EmailReplyMatch | null> {
  const deps = getDeps();
  const connectorId =
    (await deps.resolveConnectorId({
      explicitConnectorId: opts.connectorId,
      senderIdentityId: opts.senderIdentityId,
      userId: opts.userId,
      orgId: opts.orgId,
    })) ?? firstRegisteredConnectorId();
  const connector = getProvider(connectorId);
  return connector.findReply({
    providerThreadId: opts.providerThreadId,
    recipientEmail: opts.recipientEmail,
    sentAfter: opts.sentAfter,
    userId: opts.userId,
  });
}
