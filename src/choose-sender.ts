// Which provider sends a mail, and from which address (cinatra#7121): the owner
// of the sender address. Nothing is sent when there is no single owner, and the
// error says why in words a person can act on.

import { addressKey, isPersonalMailbox, type PersonsEmailProvider } from "./providers";

export type SenderRequest = {
  /** The address the mail is to be sent from. */
  fromEmail?: string;
  /** The provider the call names, by its connector id. */
  connectorId?: string;
  /** The call has to name its sender address (every mail of an agent run). */
  addressRequired?: boolean;
};

export type ChosenSender = {
  provider: PersonsEmailProvider;
  fromEmail: string;
  /** Names of other providers that could not be read and may own the address too. */
  notRead: string[];
};

const NOTHING_SENT = "No email was sent:";

const nameOf = (provider: PersonsEmailProvider): string => provider.connector.definition.name;
const namesOf = (providers: readonly PersonsEmailProvider[]): string => providers.map(nameOf).sort().join(" and ");

function unreadable(providers: readonly PersonsEmailProvider[]): string {
  return `${namesOf(providers)} could not be read. Check that it is connected, then try again.`;
}

/** The provider and address for a call that names no address. */
function chooseWithoutAddress(
  providers: readonly PersonsEmailProvider[],
  { connectorId, addressRequired }: SenderRequest,
): ChosenSender {
  if (addressRequired) throw new Error(`${NOTHING_SENT} the call does not name the address to send from.`);

  // A provider that could not be read may be a second one, so it counts.
  const possible = providers.filter(({ state }) => state !== "not_connected");
  if (possible.length === 0) {
    throw new Error(`${NOTHING_SENT} you have no connected mailbox and no sending service you can use.`);
  }
  if (possible.length > 1) {
    throw new Error(`${NOTHING_SENT} ${namesOf(possible)} can send. Name the address to send from.`);
  }
  const [provider] = possible;
  if (provider.state === "unknown" || (!provider.accountEmail && !provider.addressesComplete)) {
    throw new Error(`${NOTHING_SENT} ${unreadable(possible)}`);
  }
  if (connectorId && provider.connector.definition.connectorId !== connectorId) {
    throw new Error(`${NOTHING_SENT} "${connectorId}" is not an email provider you can use.`);
  }
  const fromEmail =
    provider.accountEmail ?? (provider.addresses.size === 1 ? [...provider.addresses.values()][0] : undefined);
  if (!fromEmail) {
    throw new Error(`${NOTHING_SENT} ${nameOf(provider)} does not say which address is its own. Name the address to send from.`);
  }
  return { provider, fromEmail, notRead: [] };
}

/**
 * The provider that sends and the address it sends from.
 *
 * A personal mailbox comes before a sending service that owns the same address,
 * because only the mailbox receives the answers. A known owner sends also when
 * another provider could not be read: the mail leaves from its right address, and
 * one provider that is down does not stop the others. A setting that names a provider
 * for this category will decide before that order: this function is its place.
 */
export function chooseSender(providers: readonly PersonsEmailProvider[], request: SenderRequest): ChosenSender {
  const address = request.fromEmail?.trim();
  if (!address) return chooseWithoutAddress(providers, request);

  const { connectorId } = request;
  const candidates = connectorId
    ? providers.filter(({ connector }) => connector.definition.connectorId === connectorId)
    : providers;
  if (connectorId && candidates.length === 0) {
    throw new Error(`${NOTHING_SENT} "${connectorId}" is not an email provider you can use.`);
  }

  const key = addressKey(address);
  const holds = (provider: PersonsEmailProvider) => provider.addresses.has(key);
  const mayHold = (provider: PersonsEmailProvider) =>
    provider.state !== "not_connected" && !provider.addressesComplete && !holds(provider);
  const unread = candidates.filter(mayHold);
  const ranks = [candidates.filter(isPersonalMailbox), candidates.filter((provider) => !isPersonalMailbox(provider))];
  for (const rank of ranks) {
    const owners = rank.filter((provider) => provider.state === "connected" && holds(provider));
    if (owners.length > 1) {
      throw new Error(`${NOTHING_SENT} ${namesOf(owners)} both send from ${address}. Name one of them.`);
    }
    if (owners.length === 1) {
      return { provider: owners[0], fromEmail: owners[0].addresses.get(key)!, notRead: unread.map(nameOf).sort() };
    }
  }
  if (unread.length > 0) {
    throw new Error(`${NOTHING_SENT} it is not known whether ${namesOf(unread)} sends from ${address}. ${unreadable(unread)}`);
  }

  const disconnected = candidates.filter((provider) => provider.state === "not_connected" && holds(provider));
  if (disconnected.length > 0) {
    throw new Error(
      `${NOTHING_SENT} ${namesOf(disconnected)}, which sends from ${address}, is not connected. Connect it, then try again.`,
    );
  }
  throw new Error(
    connectorId
      ? `${NOTHING_SENT} ${namesOf(candidates)} cannot send from ${address}.`
      : `${NOTHING_SENT} no mailbox or sending service you can use sends from ${address}. ` +
          `Connect the mailbox of that address, or refresh its sending addresses.`,
  );
}
