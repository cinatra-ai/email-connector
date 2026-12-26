import type { EmailConnector } from "./contract";

export function readAddress(value: string): string | undefined {
  let open = -1;
  let close = -1;
  let quoted = false;
  let quotedBracket = false;
  let separator = false;
  let at = false;

  for (let i = 0; i < value.length; i++) {
    const ch = value[i];
    if (close >= 0) {
      if (ch.trim()) return undefined;
    } else if (quoted) {
      if (ch === "\\") i++;
      else if (ch === '"') quoted = false;
      if (value[i] === "<" || value[i] === ">") quotedBracket = true;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === "<") {
      if (open >= 0) return undefined;
      open = i;
      quotedBracket = false; // Brackets in the display name are harmless.
    } else if (ch === ">") {
      if (open < 0) return undefined;
      close = i;
    } else if (open < 0) {
      if (ch === "," || ch === ";") separator = true;
      if (ch === "@") at = true;
    }
  }
  if (quoted || quotedBracket || (open >= 0 && close < 0) || (separator && at)) return undefined;
  return (open < 0 ? value : value.slice(open + 1, close)).trim() || undefined;
}

type Ownership = "owns" | "off" | "no" | "unknown";

async function readOwnership(connector: EmailConnector, wanted: string, userId: string): Promise<Ownership> {
  try {
    const { status, accountEmail } = await connector.getStatus({ userId });
    if (!["connected", "incomplete", "not_connected"].includes(status)) return "unknown";
    if (accountEmail != null && typeof accountEmail !== "string") return "unknown";
    const match = status === "connected" ? "owns" : "off";
    if (accountEmail && readAddress(accountEmail)?.toLowerCase() === wanted) return match;

    if (connector.definition.supportsCustomFrom !== true || connector.listFromAddresses === undefined) return "no";
    const rows = await connector.listFromAddresses({ userId });
    if (!Array.isArray(rows)) return "unknown";
    // A match counts only if every row supplies a string.
    let found = false;
    for (const { email } of rows) {
      if (typeof email !== "string") return "unknown";
      if (readAddress(email)?.toLowerCase() === wanted) found = true;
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
): Promise<{ connector: EmailConnector; fromEmail: string }> {
  address = address.trim();
  const fromEmail = readAddress(address);
  const nobody = `No email was sent: no mailbox or sending service you can use sends from ${address}. ` +
    "Connect the mailbox of that address, or refresh its sending addresses.";
  if (!fromEmail) throw new Error(nobody);
  const wanted = fromEmail.toLowerCase();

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
  if (preferred.length === 1) return { connector: preferred[0], fromEmail };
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
