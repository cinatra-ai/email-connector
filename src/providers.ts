// Read live email-send registrations in host order. Only a named address
// needs ownership checks. A connected provider owns its account address
// and, if it supports custom senders, the addresses it lists.

import type { EmailConnector } from "./contract";

/** A live provider with the package it registered under. Two providers may
 *  share a connector id; the package tells them apart. */
export type EmailProviderEntry = { packageName: string; connector: EmailConnector };

/**
 * A provider as read for the acting person. `addresses`
 * maps each comparison key to the provider's own spelling.
 */
export type PersonsEmailProvider = EmailProviderEntry & {
  /** `unknown` when the provider's state could not be read; its other values are then not used. */
  state: "connected" | "not_connected" | "unknown";
  addresses: ReadonlyMap<string, string>;
  /** False when something could not be read, so it may own further addresses. */
  addressesComplete: boolean;
};

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isFilled = (value: unknown): value is string => typeof value === "string" && value.trim() !== "";

/** Structural guard: a capability impl is `unknown` by contract, so its shape
 *  is checked before anything trusts it. */
function isEmailConnector(impl: unknown): impl is EmailConnector {
  if (!isObject(impl) || !isObject(impl.definition)) return false;
  const { connectorId, name } = impl.definition;
  const functions = [impl.send, impl.findReply, impl.getStatus];
  return isFilled(connectorId) && isFilled(name) && functions.every((member) => typeof member === "function");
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

// One unquoted local part and at least two domain labels, including IDNs.
const local = /^[\p{L}\p{M}\p{N}!#$%&'*+/=?^_`{|}~-]+$/u;
const label = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]*[\p{L}\p{M}\p{N}])?$/u;

export function addressKey(address: string): string {
  const lower = address.trim().toLowerCase();
  try {
    const [user, domain] = addressOf(address).split("@");
    // A fixed last label keeps URL from interpreting numeric domains as IPv4.
    const suffix = ".example";
    const host = new URL(`https://${domain}${suffix}`).hostname;
    return `${user.toLowerCase()}@${host.slice(0, -suffix.length)}`;
  } catch {
    return lower;
  }
}

function warnUnread(entry: EmailProviderEntry, what: string, err: unknown): void {
  console.warn(
    `[email-connector] reading ${what} of ${entry.connector.definition.name} failed: ` +
      `${err instanceof Error ? err.message : String(err)}`,
  );
}

/** The address a provider answered with, or an Error when it is not one plain address. */
function addressOf(value: unknown): string {
  const raw = typeof value === "string" ? value : "";
  const address = raw.trim();
  const [user, domain, extra] = address.split("@");
  if (
    /[\r\n]/.test(raw) ||
    extra !== undefined ||
    !domain?.includes(".") ||
    !user.split(".").every((part) => local.test(part)) ||
    !domain.split(".").every((part) => label.test(part))
  ) {
    throw new Error("the answer holds something that is not an email address");
  }
  return address;
}

const STATES = new Map<unknown, PersonsEmailProvider["state"]>([
  ["connected", "connected"],
  ["incomplete", "not_connected"],
  ["not_connected", "not_connected"],
]);

async function readProvider(entry: EmailProviderEntry, userId: string): Promise<PersonsEmailProvider> {
  const { connector } = entry;
  const addresses = new Map<string, string>();
  const add = (address: string) => {
    const key = addressKey(address);
    if (!addresses.has(key)) addresses.set(key, address);
  };
  let addressesComplete = true;
  /** Runs one step of the reading; when it fails, further addresses are possible. */
  const attempt = async (what: string, step: () => unknown): Promise<void> => {
    try {
      await step();
    } catch (err) {
      warnUnread(entry, what, err);
      addressesComplete = false;
    }
  };

  let status: unknown;
  let state: PersonsEmailProvider["state"] | undefined;
  await attempt("the state", async () => {
    status = await connector.getStatus({ userId });
    state = isObject(status) ? STATES.get(status.status) : undefined;
    if (!state) throw new Error("the answer has no known state");
  });
  if (!state) return { ...entry, state: "unknown", addresses, addressesComplete };

  await attempt("the account address", () => {
    const stated = (status as { accountEmail?: unknown }).accountEmail;
    // An account without an address says so by leaving it out or blank.
    if (stated === undefined || stated === null || (typeof stated === "string" && !stated.trim())) return;
    add(addressOf(stated));
  });

  if (connector.definition.supportsCustomFrom === true) {
    await attempt("the sending addresses", async () => {
      if (connector.listFromAddresses === undefined) return;
      if (typeof connector.listFromAddresses !== "function") throw new Error("listFromAddresses is not a function");
      const listed: unknown = await connector.listFromAddresses({ userId });
      if (!Array.isArray(listed)) throw new Error("the answer is not a list");
      for (const row of listed) {
        await attempt("a sending address", () => add(addressOf(isObject(row) ? row.email : undefined)));
      }
    });
  }

  return { ...entry, state, addresses, addressesComplete };
}

/** Read each provider's connection and addresses for the acting person. */
export function readPersonsProviders(
  entries: readonly EmailProviderEntry[],
  userId: string,
): Promise<PersonsEmailProvider[]> {
  return Promise.all(entries.map((entry) => readProvider(entry, userId)));
}
