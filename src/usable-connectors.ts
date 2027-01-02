// Which email connectors may this person use? (cinatra#7121)
//
// The host answers it: an administrator can limit a connector to some people.
// Without an answer no connector is used. Another one never takes the place of
// one that could not be asked about.

import type { HostCapabilitiesPort } from "@cinatra-ai/sdk-extensions";
import type { EmailConnector } from "./contract";
import { EmailNotSentError } from "./not-sent";

/** The part of the host service that is used here. */
type ConnectorAccess = {
  mayUseConnector(input: {
    packageName: string;
    userId: string;
    orgId: string;
  }): Promise<{ allowed: boolean; reason?: string }>;
};

/** `refusal` says why, when there are connectors and the person may use none of them. */
export type UsableConnectors = { connectors: readonly EmailConnector[]; refusal?: string };

/** Throws without an answer: `outcome` begins the message and says what did not happen, such as "No email was sent". */
export async function usableConnectors(
  capabilities: Pick<HostCapabilitiesPort, "resolveProviders">,
  connectors: readonly EmailConnector[],
  person: { userId?: string; orgId?: string },
  outcome: string,
): Promise<UsableConnectors> {
  if (connectors.length === 0) return { connectors };
  const userId = person.userId?.trim();
  const orgId = person.orgId?.trim();
  if (!userId || !orgId) {
    throw new EmailNotSentError(`${outcome}: the call names no person in an organization.`);
  }
  const access = capabilities.resolveProviders("@cinatra-ai/host:connector-access")[0]?.impl as
    | Partial<ConnectorAccess>
    | undefined;
  const mayUseConnector = access?.mayUseConnector?.bind(access);
  if (!mayUseConnector) {
    throw new EmailNotSentError(
      `${outcome}: this version of Cinatra cannot say who may use an email connector. Update Cinatra.`,
    );
  }
  const registered = capabilities.resolveProviders("email-send");
  let answers: { allowed: boolean; reason?: string }[];
  try {
    answers = await Promise.all(
      connectors.map(async (connector) => {
        const packageName = registered.find(({ impl }) => impl === connector)?.packageName;
        return packageName === undefined ? { allowed: false } : mayUseConnector({ packageName, userId, orgId });
      }),
    );
  } catch (error) {
    console.warn(
      `[email-connector] could not read who may use a connector: ${error instanceof Error ? error.message : String(error)}`,
    );
    throw new EmailNotSentError(
      `${outcome}: it could not be read which email connectors this person may use. Try again later.`,
    );
  }
  const usable = connectors.filter((_, index) => answers[index]?.allowed === true);
  if (usable.length > 0) return { connectors: usable };
  return {
    connectors: usable,
    refusal: answers.some((answer) => answer?.reason === "not_a_member")
      ? "this person is not a member of the organization."
      : "this person may use none of the email connectors. An administrator can install one or give access.",
  };
}
