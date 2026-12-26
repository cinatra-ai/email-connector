import type { EmailConnector } from "./contract";

function plainAddress(value: string): string {
  const open = value.indexOf("<");
  const close = value.indexOf(">", open + 1);
  const address = open >= 0 && close >= 0 ? value.slice(open + 1, close) : value;
  return address.trim().toLowerCase();
}

type Ownership = "owns" | "off" | "no" | "unknown";

async function readOwnership(connector: EmailConnector, wanted: string, userId: string): Promise<Ownership> {
  try {
    const { status, accountEmail } = await connector.getStatus({ userId });
    if (!["connected", "incomplete", "not_connected"].includes(status)) return "unknown";
    if (accountEmail != null && typeof accountEmail !== "string") return "unknown";
    const match = status === "connected" ? "owns" : "off";
    if (accountEmail && plainAddress(accountEmail) === wanted) return match;

    if (connector.definition.supportsCustomFrom !== true || connector.listFromAddresses === undefined) return "no";
    const rows = await connector.listFromAddresses({ userId });
    if (!Array.isArray(rows)) return "unknown";
    // A match counts only if the whole list can be read.
    let found = false;
    for (const { email } of rows) {
      if (typeof email !== "string") return "unknown";
      if (plainAddress(email) === wanted) found = true;
    }
    return found ? match : "no";
  } catch {
    return "unknown";
  }
}

function namesOf(connectors: readonly EmailConnector[]): string {
  const names = connectors.map((c) => c.definition.name.trim()).sort();
  return names.length > 1 ? `${names.slice(0, -1).join(", ")} and ${names.at(-1)}` : names.join();
}

export async function chooseSender(
  connectors: readonly EmailConnector[],
  address: string,
  userId: string,
  connectorId?: string,
): Promise<EmailConnector> {
  address = address.trim();
  const wanted = plainAddress(address);
  const nobody = `No email was sent: no mailbox or sending service you can use sends from ${address}. ` +
    "Connect the mailbox of that address, or refresh its sending addresses.";
  if (!wanted) throw new Error(nobody);

  const candidates = connectorId ? connectors.filter((c) => c.definition.connectorId === connectorId) : connectors;
  if (connectorId && !candidates.length) {
    throw new Error(`No email was sent: "${connectorId}" is not an email provider you can use.`);
  }
  const answers = await Promise.all(candidates.map((c) => readOwnership(c, wanted, userId)));
  const withAnswer = (answer: Ownership) => candidates.filter((_, i) => answers[i] === answer);
  const unknown = withAnswer("unknown");
  for (const c of unknown) console.warn(`[email-connector] ${c.definition.name} could not be read.`);

  const owners = withAnswer("owns");
  const mailboxes = owners.filter((c) => c.definition.connectionScope === "user");
  const preferred = mailboxes.length ? mailboxes : owners;
  if (preferred.length === 1) return preferred[0];
  if (preferred.length > 1) {
    throw new Error(`No email was sent: ${namesOf(preferred)} each send from ${address}. Name one of them.`);
  }
  if (unknown.length) {
    const names = namesOf(unknown);
    const they = unknown.length > 1 ? "they are" : "it is";
    throw new Error(
      `No email was sent: it is not known whether ${names} can send from ${address}. ` +
      `${names} could not be read. Check that ${they} connected, then try again.`,
    );
  }
  const off = withAnswer("off");
  if (off.length) {
    const state = off.length > 1 ? "which are not connected. Connect one of them" : "which is not connected. Connect it";
    throw new Error(`No email was sent: ${address} belongs to ${namesOf(off)}, ${state}, then try again.`);
  }
  if (connectorId) throw new Error(`No email was sent: ${namesOf(candidates)} cannot send from ${address}.`);
  throw new Error(nobody);
}
