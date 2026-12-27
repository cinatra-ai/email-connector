import type { EmailConnector } from "./contract";

async function offers(provider: EmailConnector, address: string, userId: string): Promise<boolean> {
  if (provider.definition.supportsCustomFrom !== true) return false;
  if (typeof provider.listFromAddresses !== "function") return false;
  const { status } = await provider.getStatus({ userId });
  if (status === "not_connected" || status === "incomplete") return false;
  if (status !== "connected") throw new Error("Unknown mailbox status");
  const rows = await provider.listFromAddresses({ userId });
  if (!Array.isArray(rows)) throw new Error("Invalid sender list");
  let found = false;
  for (const { email } of rows) {
    if (typeof email !== "string") throw new Error("Invalid sender row");
    if (email.toLowerCase() === address) found = true;
  }
  return found;
}

/**
 * The mailboxes that offer the sender address, or null when that could not be
 * read: the providers cannot be listed, or a mailbox's status or address list
 * fails or is not understood. Null is never "no other mailbox offers it".
 */
export async function offeringMailboxes(
  listProviders: () => readonly EmailConnector[],
  sender: string,
  userId: string,
): Promise<readonly EmailConnector[] | null> {
  const address = sender.trim().toLowerCase();
  try {
    const providers = listProviders();
    const offered = await Promise.all(providers.map((provider) => offers(provider, address, userId)));
    return providers.filter((_, index) => offered[index]);
  } catch {
    return null;
  }
}
