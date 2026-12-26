import "server-only";

// Route by sender address when given, otherwise by provider, identity or
// registration order. Apply the development override and record successful sends.

import { errorText } from "./error-text";
import { chooseSender } from "./choose-sender";
import type { EmailSendReceipt, EmailSystemMessage } from "./contract";
import type { EmailProviderEntry } from "./providers";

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
 * The connector's `register(ctx)` wires the host's persistence and routing
 * dependencies via `configureEmailSystem`.
 */
export interface EmailSystemDeps {
  listProviders: () => readonly EmailProviderEntry[];
  resolveConnectorId: (opts: {
    senderIdentityId?: string;
    userId: string;
    orgId?: string;
  }) => Promise<string | null>;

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
      /** The package the provider that sent registered under. */
      providerPackageName: string;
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
}

// CROSS-COMPILATION SINGLETON:
// Next.js 16 produces SEPARATE bundler compilations for instrumentation,
// route handlers, RSC, etc. Each compilation gets its own copy of this
// module file, so a plain module-level `let _deps` produces a DIFFERENT
// per-compilation slot. configureEmailSystem(deps) runs in instrumentation
// and writes ITS _deps; getDeps() runs in route handlers and reads its own
// _deps that's still null → "email system not configured" on every send.
// Anchoring the deps slot on globalThis via a namespaced+versioned
// Symbol.for() key makes the configuration visible across every
// compilation in the same Node process.
// The version moves with the shape of `EmailSystemDeps`, so two builds of this
// package in one process keep their own slot.
const EMAIL_SYSTEM_DEPS_KEY = Symbol.for(
  "@cinatra-ai/email-connector:facade-deps/v3",
);
type DepsHolder = { [k: symbol]: EmailSystemDeps | null | undefined };
const _depsHolder = globalThis as unknown as DepsHolder;
function _readDeps(): EmailSystemDeps | null {
  return _depsHolder[EMAIL_SYSTEM_DEPS_KEY] ?? null;
}
function _writeDeps(deps: EmailSystemDeps | null): void {
  _depsHolder[EMAIL_SYSTEM_DEPS_KEY] = deps;
}

/** Wire the host's services into the facade. Called at activation. */
export function configureEmailSystem(deps: EmailSystemDeps): void {
  _writeDeps(deps);
}

function getDeps(): EmailSystemDeps {
  const deps = _readDeps();
  if (!deps) {
    throw new Error(
      "@cinatra-ai/email-connector: email system not configured. " +
        "This extension's register(ctx) configures it at activation.",
    );
  }
  return deps;
}

// ---------------------------------------------------------------------------
// Public facade
// ---------------------------------------------------------------------------

/** The mail left. The rest is what the provider's receipt says; `notRead` names
 *  other providers that could not be read and may own the sender address too. */
export type EmailSendResult = Omit<EmailSendReceipt, "providerMessageId"> & {
  sent: true;
  /** Absent when the receipt names none. */
  providerMessageId?: string;
  notRead?: string[];
};

const RECEIPT_IDS = ["providerMessageId", "providerThreadId", "internetMessageId"] as const;

function receiptText(receipt: unknown, key: keyof EmailSendReceipt): string | undefined {
  if (typeof receipt !== "object" || receipt === null) return undefined;
  try {
    const value = (receipt as EmailSendReceipt)[key];
    return typeof value === "string" && value.trim() ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Send once and let the provider's own errors reach the caller. */
export async function sendEmailThroughSystem(
  msg: EmailSystemMessage,
  opts?: {
    /** A named provider must own any supplied address. */
    connectorId?: string;
    /** The person the call or the run belongs to. */
    userId?: string;
    orgId?: string;
    senderIdentityId?: string;
    /**
     * Soft-provenance correlation (campaign / contact / run — cinatra#1456; plus
     * the test-delivery submissionId / draftId — cinatra#1625/#1947), forwarded
     * VERBATIM to the host's sent-email object writer. The facade does not
     * interpret it.
     */
    correlation?: EmailTransportCorrelation;
  },
): Promise<EmailSendResult> {
  const deps = getDeps();
  const { userId, orgId } = opts ?? {};
  if (!userId) {
    throw new Error(
      "No email was sent: the call or run belongs to no person, so there is no mailbox to send from. " +
        "Start it as a signed-in person.",
    );
  }
  const { fromEmail: requested, ...mail } = msg;
  const senderIdentityId = opts?.senderIdentityId;
  let connectorId = opts?.connectorId?.trim() || undefined;
  if (!requested?.trim() && !connectorId) {
    connectorId = (await deps.resolveConnectorId({ senderIdentityId, userId, orgId })) ?? undefined;
  }
  const { provider, fromEmail, notRead } = await chooseSender(deps.listProviders(), userId, connectorId, requested);
  const outgoing = deps.applyDevModeOverride(fromEmail ? { ...mail, fromEmail } : mail);
  const { connectorId: id, name } = provider.connector.definition;
  const { packageName: providerPackageName } = provider;
  const { saveSentEmailObject } = deps;
  const original = await provider.connector.send(outgoing, { userId });
  const receipt: Omit<EmailSendResult, "sent" | "notRead"> = {
    providerId: receiptText(original, "providerId") ?? id,
    sentAt: receiptText(original, "sentAt") ?? new Date().toISOString(),
  };
  for (const key of RECEIPT_IDS) {
    const value = receiptText(original, key);
    if (value) receipt[key] = value;
  }

  if (saveSentEmailObject) {
    void Promise.resolve().then(() => {
      const { providerMessageId } = receipt;
      if (!providerMessageId) {
        console.warn(`[email-connector] no record of a sent email: ${name} named no message id (send succeeded)`);
        return;
      }
      return saveSentEmailObject({
        msg: outgoing,
        receipt: { ...receipt, providerMessageId },
        routing: { connectorId: id, providerPackageName, senderIdentityId, userId, orgId },
        ...(opts?.correlation ? { correlation: opts.correlation } : {}),
      });
    }).catch((err) => {
      try {
        console.warn(`[email-connector] sent-email object write failed (send succeeded): ${errorText(err)}`);
      } catch {
        // Logging is best effort too.
      }
    });
  }

  return { sent: true, ...receipt, ...(notRead.length > 0 ? { notRead } : {}) };
}
