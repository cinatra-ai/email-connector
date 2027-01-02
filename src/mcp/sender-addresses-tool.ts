// The `email_sender_addresses_list` read tool (cinatra#6461): the addresses the
// acting person may send from, as the rows an agent offers on its form. A step
// of the agent's own flow calls it without a model (`passthroughStep: "read"`);
// the agent, not the host, decides where the addresses are offered.
//
// The answer merges the optional `listFromAddresses` of every live
// `email-send` provider, in the providers' order; the first row of an address
// wins. A provider without the method gives nothing; one that fails gives
// nothing and does not fail the read. The person comes from the trusted
// request context, never from the input.

import { z } from "zod";

export const EMAIL_SENDER_ADDRESSES_TOOL_NAME = "email_sender_addresses_list";

/** Empty and strict: an input that names a person is refused. */
export const emailSenderAddressesInputSchema = z.object({}).strict();

export const EMAIL_SENDER_ADDRESSES_TOOL_DESCRIPTION =
  "List the addresses the acting person may send email from, across every connected " +
  "email provider that offers them. Read-only. Takes no arguments: the person comes " +
  "from the request context. Returns { items: [{ id, title, detail }], total }; `id` " +
  "and `detail` are the address, `title` is \"Name <address>\" when the address has a " +
  "name, otherwise the address. An empty list means that no connected provider the person may " +
  "use offers an address. When the person may use none of the providers, `reason` says why.";

export type EmailSenderAddressItem = { id: string; title: string; detail: string };
export type EmailSenderAddressesResult = { items: EmailSenderAddressItem[]; total: number };

type AliasSource = {
  listFromAddresses?: (opts?: { userId?: string }) => Promise<unknown>;
};

/** The merged addresses of `providers` for `userId`, as rows. */
export async function listEmailSenderAddresses(
  providers: readonly AliasSource[],
  userId: string,
): Promise<EmailSenderAddressesResult> {
  const seen = new Map<string, EmailSenderAddressItem>();
  for (const provider of providers) {
    if (typeof provider.listFromAddresses !== "function") continue;
    let aliases: unknown;
    try {
      aliases = await provider.listFromAddresses({ userId });
    } catch {
      continue;
    }
    if (!Array.isArray(aliases)) continue;
    for (const alias of aliases) {
      const email = (alias as { email?: unknown } | null)?.email;
      if (typeof email !== "string" || email.length === 0 || seen.has(email)) continue;
      const displayName = (alias as { displayName?: unknown }).displayName;
      const title = typeof displayName === "string" && displayName ? `${displayName} <${email}>` : email;
      seen.set(email, { id: email, title, detail: email });
    }
  }
  const items = [...seen.values()];
  return { items, total: items.length };
}
