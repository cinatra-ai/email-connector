import type { EmailConnector } from "./contract";

export async function offeredSender(
  providers: readonly EmailConnector[],
  sender: string,
  userId: string,
): Promise<string | null> {
  const address = sender.trim().toLowerCase();
  const results = await Promise.allSettled(providers.map(async (provider) => {
    if (provider.definition.supportsCustomFrom !== true) return null;
    if (typeof provider.listFromAddresses !== "function") return null;
    const { status } = await provider.getStatus({ userId });
    if (status !== "connected") return null;
    const rows = await provider.listFromAddresses({ userId });
    if (!Array.isArray(rows)) throw new Error("Invalid sender list");
    let found = false;
    for (const { email } of rows) {
      if (typeof email !== "string") throw new Error("Invalid sender row");
      if (email.toLowerCase() === address) found = true;
    }
    return found ? provider.definition.connectorId : null;
  }));
  let owner: string | null = null;
  for (const result of results) {
    if (result.status === "rejected") return null;
    if (result.value === null) continue;
    if (owner !== null) return null;
    owner = result.value;
  }
  return owner;
}
