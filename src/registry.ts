import "server-only";

// ---------------------------------------------------------------------------
// @cinatra-ai/email-connector — provider registry.
//
// Every EmailConnector implementation registers itself here at boot via
// `registerEmailConnector(c)`. The facade (see `./facade.ts`) reads from
// this registry to route `sendEmailThroughSystem` / `findReplyThroughSystem`
// calls to the right provider.
//
// In-memory singleton. The set is populated at process boot via
// `src/lib/register-email-providers.ts` and persists for the lifetime of
// the process. Re-registration is idempotent (replace-by-id semantics
// matching objectTypeRegistry / objectSyncAdapterRegistry conventions).
//
// CROSS-COMPILATION SINGLETON: Next.js 16 produces SEPARATE bundler
// compilations for instrumentation, route handlers, RSC, edge, etc. Each
// compilation has its own module cache, so a plain
// `export const x = new Impl()` produces a DIFFERENT instance per
// compilation that imports it. That split the email-connector registry —
// `src/lib/register-email-providers.ts` (instrumentation compilation)
// registered connectors into ITS instance, while `src/lib/email-system.ts`
// (route-handler compilation) read its own empty instance and
// `sendPlatformEmail` threw "No connected email provider" on every send.
// Anchoring on `globalThis` via a namespaced+versioned `Symbol.for(...)`
// key makes the registry a true per-process singleton across every
// compilation in the same Node process.
// ---------------------------------------------------------------------------

import type { EmailConnector } from "./contract";

class EmailConnectorRegistryImpl {
  private entries: Map<string, EmailConnector> = new Map();
  // Lazy EXTERNAL provider source (transport-registration cutover): connectors that self-registered
  // behind the `email-send` capability surface here without this facade (or
  // the host) importing any provider package. Pulled on EVERY read so a
  // capability teardown is reflected immediately and activation order never
  // matters. Direct registrations win over external ones with the same id.
  private externalResolver: (() => readonly EmailConnector[]) | null = null;

  register(connector: EmailConnector): void {
    const id = connector.definition.connectorId;
    if (this.entries.has(id) && this.entries.get(id) !== connector) {
      // Replace-by-id; logs the override for debugging boot-time race.
      console.warn(
        `[emailConnectorRegistry] Replacing existing email connector "${id}"`,
      );
    }
    this.entries.set(id, connector);
  }

  setExternalResolver(resolver: (() => readonly EmailConnector[]) | null): void {
    this.externalResolver = resolver;
  }

  private externalProviders(): readonly EmailConnector[] {
    if (!this.externalResolver) return [];
    try {
      return this.externalResolver();
    } catch {
      // A broken external resolver must never take down direct registrations.
      return [];
    }
  }

  get(id: string): EmailConnector | null {
    const direct = this.entries.get(id);
    if (direct) return direct;
    return (
      this.externalProviders().find((c) => c.definition.connectorId === id) ?? null
    );
  }

  listAll(): readonly EmailConnector[] {
    return this.merge(this.externalProviders());
  }

  /** The same list, but a failure of the external resolver is thrown, not read as "none". */
  listAllOrThrow(): readonly EmailConnector[] {
    return this.merge(this.externalResolver ? this.externalResolver() : []);
  }

  private merge(external: readonly EmailConnector[]): readonly EmailConnector[] {
    const out = new Map<string, EmailConnector>();
    for (const c of external) {
      const id = c.definition.connectorId;
      if (!out.has(id)) out.set(id, c);
    }
    // Direct registrations override external ones with the same id.
    for (const [id, c] of this.entries) out.set(id, c);
    return Array.from(out.values());
  }

  size(): number {
    return this.listAll().length;
  }

  /** @internal Only for tests. */
  _clearForTests(): void {
    this.entries.clear();
    this.externalResolver = null;
  }
}

// Anchor the singleton on globalThis so every Next.js compilation in the
// same Node process shares the same registry instance. The Symbol.for key
// is namespaced + versioned — /v3 carries the external-resolver shape (transport-registration cutover)
// and listAllOrThrow, so an older instance still living in memory during a rolling dev reload
// can never be read through the new class surface.
const EMAIL_CONNECTOR_REGISTRY_KEY = Symbol.for(
  "@cinatra-ai/email-connector:registry/v3",
);
type RegistryHolder = { [k: symbol]: EmailConnectorRegistryImpl | undefined };
const _globalHolder = globalThis as unknown as RegistryHolder;
export const emailConnectorRegistry: EmailConnectorRegistryImpl =
  _globalHolder[EMAIL_CONNECTOR_REGISTRY_KEY] ??
  (_globalHolder[EMAIL_CONNECTOR_REGISTRY_KEY] = new EmailConnectorRegistryImpl());

/**
 * Register an email connector at boot. Called once per provider package
 * from `src/lib/register-email-providers.ts`.
 */
export function registerEmailConnector(connector: EmailConnector): void {
  emailConnectorRegistry.register(connector);
}

/**
 * List every registered email connector — used by the host's
 * `listInstalledEmailConnectorStatuses()` UI to surface connection status.
 */
export function listInstalledEmailConnectors(): readonly EmailConnector[] {
  return emailConnectorRegistry.listAll();
}
