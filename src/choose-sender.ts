// A named address decides who sends. Otherwise use the selected provider
// or try providers in registration order.

import { readAddress, isPersonalMailbox, readPersonsProviders, type EmailProviderEntry, type PersonsEmailProvider } from "./providers";

type ChosenSender = {
  provider: EmailProviderEntry;
  fromEmail?: string;
  notRead: string[];
};

const NOTHING_SENT = "No email was sent:";

const nameOf = (provider: PersonsEmailProvider): string => provider.connector.definition.name.trim();

/** Their names; two providers with one name are told apart by their package. */
function namesOf(providers: readonly PersonsEmailProvider[]): string {
  const names = providers
    .map((provider) => {
      const name = nameOf(provider);
      return providers.filter((other) => nameOf(other) === name).length > 1 ? `${name} (${provider.packageName})` : name;
    })
    .sort();
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join();
}

function unreadable(providers: readonly PersonsEmailProvider[]): string {
  const they = providers.length > 1 ? "they are" : "it is";
  return `${namesOf(providers)} could not be read. Check that ${they} connected, then try again.`;
}

export async function chooseSender(
  entries: readonly EmailProviderEntry[],
  userId: string,
  connectorId?: string,
  requested?: string,
): Promise<ChosenSender> {
  const matches = (entry: EmailProviderEntry) => entry.connector.definition.connectorId === connectorId;
  const named = connectorId ? entries.find(matches) : undefined;
  if (connectorId && !named) {
    throw new Error(`${NOTHING_SENT} "${connectorId}" is not an email provider you can use.`);
  }

  const address = requested?.trim();
  if (!address) {
    if (named) return { provider: named, notRead: [] };
    if (!entries.length) {
      throw new Error(`${NOTHING_SENT} you have no connected mailbox and no sending service you can use.`);
    }
    for (const provider of entries) {
      // A switched-off service can still send with its stored key.
      if (!isPersonalMailbox(provider)) return { provider, notRead: [] };
      try {
        if ((await provider.connector.getStatus({ userId })).status === "not_connected") continue;
      } catch {
        // An unreadable state does not mean the mailbox cannot send.
      }
      return { provider, notRead: [] };
    }
    // All mailboxes are disconnected. Let the first report its error.
    return { provider: entries[0], notRead: [] };
  }

  // A mailbox receives replies, so prefer it over a service with the same address.
  const candidates = await readPersonsProviders(named ? entries.filter(matches) : entries, userId);
  const key = readAddress(requested)?.key;
  const holds = (provider: PersonsEmailProvider) => key !== undefined && provider.addresses.has(key);
  const mayHold = (provider: PersonsEmailProvider) =>
    provider.state === "unknown" || (provider.state === "connected" && !provider.addressesComplete && !holds(provider));
  const unread = candidates.filter(mayHold);
  const ranks = [candidates.filter(isPersonalMailbox), candidates.filter((provider) => !isPersonalMailbox(provider))];
  for (const rank of ranks) {
    const owners = rank.filter((provider) => provider.state === "connected" && holds(provider));
    if (owners.length > 1) {
      const ids = new Set(owners.map(({ connector }) => connector.definition.connectorId));
      const advice = ids.size === owners.length ? "Name one of them." : "Disconnect all but one of them.";
      throw new Error(`${NOTHING_SENT} ${namesOf(owners)} each send from ${address}. ${advice}`);
    }
    if (owners.length === 1) {
      return { provider: owners[0], fromEmail: owners[0].addresses.get(key!)!, notRead: unread.map(nameOf).sort() };
    }
  }
  if (unread.length > 0) {
    throw new Error(`${NOTHING_SENT} it is not known whether ${namesOf(unread)} can send from ${address}. ${unreadable(unread)}`);
  }

  const disconnected = candidates.filter((provider) => provider.state === "not_connected" && holds(provider));
  if (disconnected.length > 0) {
    const state = disconnected.length > 1 ? "which are not connected. Connect one of them" : "which is not connected. Connect it";
    throw new Error(`${NOTHING_SENT} ${address} belongs to ${namesOf(disconnected)}, ${state}, then try again.`);
  }
  throw new Error(
    connectorId
      ? `${NOTHING_SENT} ${namesOf(candidates)} cannot send from ${address}.`
      : `${NOTHING_SENT} no mailbox or sending service you can use sends from ${address}. ` +
          `Connect the mailbox of that address, or refresh its sending addresses.`,
  );
}
