// The email providers a person can use and the addresses each one owns: the one
// answer the sending road and the search for answers both work with
// (cinatra#7121).
//
// A provider registers behind the host's `email-send` capability. It owns the
// address of its account (`getStatus`). It owns the addresses it lists
// (`listFromAddresses`) only when it sends from the address a mail names
// (`supportsCustomFrom: true`); any other provider sends from its own address
// whatever the mail says. It owns them only while it is connected for the
// person. The host says whether the person may use it at all.
//
// What is known stays known: a list that cannot be read takes neither the state
// nor the account's address away, it leaves the addresses incomplete.
//
// Type-only imports, no host import. The order in which providers registered
// plays no part anywhere here.

import type { HostConnectorAccessService } from "@cinatra-ai/sdk-extensions";
import type { EmailConnector, EmailConnectorStatusResult } from "./contract";

/** A live provider with the package it registered under. Two providers may
 *  share a connector id; the package tells them apart. */
export type EmailProviderEntry = { packageName: string; connector: EmailConnector };

/** The person a call or a run belongs to, from the trusted request context. */
export type EmailPerson = { userId: string; orgId?: string };

/**
 * A provider the person may use, as it was read for that person. `addresses`
 * holds each address known to be its own, by its lower-case form and in the
 * provider's own spelling.
 */
export type PersonsEmailProvider = EmailProviderEntry & {
  /** `unknown` when the provider's state could not be read. */
  state: "connected" | "not_connected" | "unknown";
  /** The account's own address, when the provider states it. */
  accountEmail?: string;
  addresses: ReadonlyMap<string, string>;
  /** False when something could not be read, so it may own further addresses. */
  addressesComplete: boolean;
};

/** Structural guard: a capability impl is `unknown` by contract, so its shape
 *  is checked before anything trusts it. */
function isEmailConnector(impl: unknown): impl is EmailConnector {
  if (typeof impl !== "object" || impl === null) return false;
  const candidate = impl as {
    definition?: { connectorId?: unknown; name?: unknown };
    send?: unknown;
    findReply?: unknown;
    getStatus?: unknown;
  };
  return (
    typeof candidate.definition?.connectorId === "string" &&
    typeof candidate.definition?.name === "string" &&
    typeof candidate.send === "function" &&
    typeof candidate.findReply === "function" &&
    typeof candidate.getStatus === "function"
  );
}

/** The well-shaped providers among the live `email-send` registrations. */
export function emailProviderEntries(
  registered: readonly { packageName: string; impl: unknown }[],
): EmailProviderEntry[] {
  return registered.flatMap(({ packageName, impl }) =>
    isEmailConnector(impl) ? [{ packageName, connector: impl }] : [],
  );
}

/** A person's own mailbox, as opposed to a sending service of the instance. */
export function isPersonalMailbox({ connector }: EmailProviderEntry): boolean {
  return connector.definition.connectionScope === "user";
}

export const addressKey = (address: string): string => address.trim().toLowerCase();

function warnUnread(entry: EmailProviderEntry, what: string, err: unknown): void {
  console.warn(
    `[email-connector] reading ${what} of ${entry.connector.definition.name} failed: ` +
      `${err instanceof Error ? err.message : String(err)}`,
  );
}

async function readProvider(entry: EmailProviderEntry, userId: string): Promise<PersonsEmailProvider> {
  const { connector } = entry;
  let status: EmailConnectorStatusResult;
  try {
    status = await connector.getStatus({ userId });
  } catch (err) {
    warnUnread(entry, "the state", err);
    return { ...entry, state: "unknown", addresses: new Map(), addressesComplete: false };
  }

  let listed: { email: string }[] = [];
  let addressesComplete = true;
  if (connector.definition.supportsCustomFrom === true && connector.listFromAddresses) {
    try {
      listed = await connector.listFromAddresses({ userId });
    } catch (err) {
      warnUnread(entry, "the sending addresses", err);
      addressesComplete = false;
    }
  }

  const accountEmail = status.accountEmail?.trim() || undefined;
  const addresses = new Map<string, string>();
  for (const address of [accountEmail, ...listed.map(({ email }) => email)]) {
    if (typeof address !== "string" || !address.trim()) continue;
    if (!addresses.has(addressKey(address))) addresses.set(addressKey(address), address.trim());
  }
  return {
    ...entry,
    state: status.status === "connected" ? "connected" : "not_connected",
    ...(accountEmail ? { accountEmail } : {}),
    addresses,
    addressesComplete,
  };
}

/**
 * The providers `person` may use, each read for that person. A provider the
 * person may not use is left out and is not asked for anything. Without the
 * host's access rule, or when it cannot answer, the whole read fails: nobody is
 * known to be allowed then.
 */
export async function readPersonsProviders(
  entries: readonly EmailProviderEntry[],
  { userId, orgId }: EmailPerson,
  access: HostConnectorAccessService | undefined,
): Promise<PersonsEmailProvider[]> {
  if (!access) {
    throw new Error(
      "No email provider can be used: this Cinatra does not say who may use one. An administrator must update Cinatra.",
    );
  }
  if (!orgId) throw new Error("No email provider can be used: the call or run belongs to no organization.");
  const read = await Promise.all(
    entries.map(async (entry) => {
      const answer = await access.mayUseConnector({
        packageName: entry.packageName,
        orgId,
        subject: { kind: "person", userId },
      });
      return answer.allowed ? [await readProvider(entry, userId)] : [];
    }),
  );
  return read.flat();
}
