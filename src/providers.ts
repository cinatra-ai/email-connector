// Each provider's connection and sender addresses for the acting person
// determine which provider sends (cinatra#7121).
//
// A provider registers behind the host's `email-send` capability. It owns the
// address of its account (`getStatus`). It owns the addresses it lists
// (`listFromAddresses`) only when it sends from the address a mail names
// (`supportsCustomFrom: true`); any other provider sends from its own address
// whatever the mail says. It owns them only while it is connected for the
// person.
//
// Every value a provider answers with is checked here, one by one, and nowhere
// else. What is known stays known: a value that is missing its form counts as
// "could not be read" and takes nothing away from the others.
//
// No host import. The order in which providers registered
// plays no part anywhere here.

import { z } from "zod";
import type { EmailConnector } from "./contract";

/** A live provider with the package it registered under. Two providers may
 *  share a connector id; the package tells them apart. */
export type EmailProviderEntry = { packageName: string; connector: EmailConnector };

/**
 * A provider as read for the acting person. `addresses`
 * holds each address known to be its own, by its lower-case form and in the
 * provider's own spelling.
 */
export type PersonsEmailProvider = EmailProviderEntry & {
  /** `unknown` when the provider's state could not be read; its other values are then not used. */
  state: "connected" | "not_connected" | "unknown";
  /** The account's own address, when the provider states it. */
  accountEmail?: string;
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

/** One plain address, by zod's own check. A quoted local part is refused: it may
 *  hold what structures a mail header. */
const plainAddress = z
  .email({ pattern: z.regexes.rfc5322Email })
  .refine((address) => !address.includes('"'));

export const addressKey = (address: string): string => address.trim().toLowerCase();

function warnUnread(entry: EmailProviderEntry, what: string, err: unknown): void {
  console.warn(
    `[email-connector] reading ${what} of ${entry.connector.definition.name} failed: ` +
      `${err instanceof Error ? err.message : String(err)}`,
  );
}

/** The address a provider answered with, or an Error when it is not one plain address. */
function addressOf(value: unknown): string {
  const address = typeof value === "string" ? value.trim() : "";
  if (!plainAddress.safeParse(address).success) throw new Error("the answer holds something that is not an email address");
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
    if (!addresses.has(addressKey(address))) addresses.set(addressKey(address), address);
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

  let accountEmail: string | undefined;
  await attempt("the account address", () => {
    const stated = (status as { accountEmail?: unknown }).accountEmail;
    // An account without an address says so by leaving it out or blank.
    if (stated === undefined || stated === null || (typeof stated === "string" && !stated.trim())) return;
    accountEmail = addressOf(stated);
    add(accountEmail);
  });

  if (connector.definition.supportsCustomFrom === true && connector.listFromAddresses) {
    await attempt("the sending addresses", async () => {
      const listed: unknown = await connector.listFromAddresses!({ userId });
      if (!Array.isArray(listed)) throw new Error("the answer is not a list");
      for (const row of listed) {
        await attempt("a sending address", () => add(addressOf(isObject(row) ? row.email : undefined)));
      }
    });
  }

  return { ...entry, state, ...(accountEmail ? { accountEmail } : {}), addresses, addressesComplete };
}

/** Read each provider's connection and addresses for the acting person. */
export function readPersonsProviders(
  entries: readonly EmailProviderEntry[],
  userId: string,
): Promise<PersonsEmailProvider[]> {
  return Promise.all(entries.map((entry) => readProvider(entry, userId)));
}
