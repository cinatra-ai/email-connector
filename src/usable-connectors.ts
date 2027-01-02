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
  mayUseConnector(input: { packageName: string; userId: string; orgId: string }): Promise<{ allowed: boolean }>;
};

/** `outcome` begins each refusal and says what did not happen, such as "No email was sent". */
export async function usableConnectors(
  capabilities: Pick<HostCapabilitiesPort, "resolveProviders">,
  connectors: readonly EmailConnector[],
  person: { userId?: string; orgId?: string },
  outcome: string,
): Promise<EmailConnector[]> {
  if (connectors.length === 0) return [];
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
  let allowed: boolean[];
  try {
    allowed = await Promise.all(
      connectors.map(async (connector) => {
        const packageName = registered.find(({ impl }) => impl === connector)?.packageName;
        return packageName !== undefined && (await mayUseConnector({ packageName, userId, orgId })).allowed === true;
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
  return connectors.filter((_, index) => allowed[index]);
}
