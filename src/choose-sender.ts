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

/** The provider and address for a call that names no address: the one provider
 *  among `providers`, which holds only the named one when the call names it. */
function chooseWithoutAddress(
  providers: readonly PersonsEmailProvider[],
  { connectorId, addressRequired }: SenderRequest,
): ChosenSender {
  if (addressRequired) throw new Error(`${NOTHING_SENT} the call does not name the address to send from.`);

  const usable = providers.filter(({ state }) => state === "connected");
  // A provider that could not be read may be a second one, so it counts.
  const unread = providers.filter(({ state }) => state === "unknown");
  if (usable.length === 0) {
    const reason = connectorId
      ? `${namesOf(providers)} is not connected. Connect it, then try again.`
      : "you have no connected mailbox and no sending service you can use.";
    throw new Error(`${NOTHING_SENT} ${unread.length > 0 ? unreadable(unread) : reason}`);
  }
  if (usable.length + unread.length > 1) {
    const doubt = unread.length > 0 ? `, and it is not known whether ${namesOf(unread)} can` : "";
    throw new Error(`${NOTHING_SENT} ${namesOf(usable)} can send${doubt}. Name the address to send from.`);
  }
  const [provider] = usable;
  // Another address it lists is not its own, also when it lists only one.
  const { accountEmail: fromEmail } = provider;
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
  const { connectorId } = request;
  const candidates = connectorId
    ? providers.filter(({ connector }) => connector.definition.connectorId === connectorId)
    : providers;
  if (connectorId && candidates.length === 0) {
    throw new Error(`${NOTHING_SENT} "${connectorId}" is not an email provider you can use.`);
  }

  const address = request.fromEmail?.trim();
  if (!address) return chooseWithoutAddress(candidates, request);

  const key = addressKey(address);
  const holds = (provider: PersonsEmailProvider) => provider.addresses.has(key);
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
      return { provider: owners[0], fromEmail: owners[0].addresses.get(key)!, notRead: unread.map(nameOf).sort() };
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
