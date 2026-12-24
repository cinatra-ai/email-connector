// Which provider is used when neither a connector id nor a sender identity
// decides it.
//
// The connector names no provider. It asks the host which provider this
// instance uses for the `email-send` capability
// (`ctx.capabilities.resolveChosenProvider`: the assigned provider, else the
// only one there is), takes that provider's implementation from the resolved
// provider list and checks that it has the members the facade needs. Every
// other outcome raises an error that tells the administrator what to do;
// nothing falls back to the provider that registered first. Type-only imports,
// no host import.

import type { EmailConnector } from "./contract";

/** The capability the provider extensions register their implementation under. */
export const EMAIL_SEND_CAPABILITY = "email-send";

/** The slice of the host capabilities port read here (structural, so an older
 *  host's port, without the optional method, still fits). */
export type EmailCapabilitiesPort = {
  resolveProviders(capability: string): { packageName: string; impl: unknown }[];
  resolveChosenProvider?(
    capability: string,
  ): { kind: "chosen"; providerId: string } | { kind: "none" } | { kind: "ambiguous" };
};

/** A live `email-send` provider with the package it registered under: the one
 *  reference that tells two providers apart when they share a connector id. */
export type EmailProviderEntry = { packageName: string; connector: EmailConnector };

const ERROR_PREFIX = "@cinatra-ai/email-connector:";

export const EMAIL_PROVIDER_ERRORS = {
  hostTooOld:
    `${ERROR_PREFIX} cannot tell which email provider is chosen: this host is too old ` +
    `(it does not offer resolveChosenProvider, SDK ABI 2.6.0). ` +
    `An administrator must update the host to a version that offers it.`,
  none:
    `${ERROR_PREFIX} no email provider is installed. ` +
    `An administrator must install and activate an email provider extension.`,
  ambiguous:
    `${ERROR_PREFIX} several email providers are installed and none is chosen. ` +
    `An administrator must choose one email provider for this instance, or remove the others.`,
  notResolved: (providerId: string) =>
    `${ERROR_PREFIX} the chosen email provider "${providerId}" is not among the active ` +
    `providers of the "${EMAIL_SEND_CAPABILITY}" capability. ` +
    `An administrator must activate that provider extension again, or choose another email provider.`,
  wrongShape: (providerId: string, missing: readonly string[]) =>
    `${ERROR_PREFIX} the chosen email provider "${providerId}" does not implement the ` +
    `email provider contract (missing: ${missing.join(", ")}). ` +
    `An administrator must update that provider extension or choose another email provider.`,
  sharedConnectorId: (connectorId: string) =>
    `${ERROR_PREFIX} several email providers share the connector id "${connectorId}" and the reply ` +
    `lookup does not say which one sent. Pass the provider package that sent, or keep only one of them active.`,
  senderNotActive: (providerPackageName: string) =>
    `${ERROR_PREFIX} the email provider "${providerPackageName}" that sent is not among the active ` +
    `providers of the "${EMAIL_SEND_CAPABILITY}" capability. ` +
    `An administrator must activate that provider extension again.`,
  senderIdMismatch: (providerPackageName: string, connectorId: string) =>
    `${ERROR_PREFIX} the email provider "${providerPackageName}" does not have the connector id "${connectorId}".`,
} as const;

/** The contract members an implementation lacks. A capability impl is `unknown`
 *  by contract, so its shape is checked before anything trusts it. */
function missingMembers(impl: unknown): string[] {
  const candidate = (typeof impl === "object" && impl !== null ? impl : {}) as {
    definition?: { connectorId?: unknown; name?: unknown };
    send?: unknown;
    findReply?: unknown;
    getStatus?: unknown;
  };
  const missing: string[] = [];
  if (typeof candidate.definition?.connectorId !== "string") missing.push("definition.connectorId");
  if (typeof candidate.definition?.name !== "string") missing.push("definition.name");
  if (typeof candidate.send !== "function") missing.push("send");
  // findReply is REQUIRED by the contract and called unconditionally by the
  // facade's reply lookup.
  if (typeof candidate.findReply !== "function") missing.push("findReply");
  if (typeof candidate.getStatus !== "function") missing.push("getStatus");
  return missing;
}

export function isEmailConnector(impl: unknown): impl is EmailConnector {
  return missingMembers(impl).length === 0;
}

/** The live, well-shaped `email-send` providers with their package names. */
export function emailProviderEntries(capabilities: EmailCapabilitiesPort): EmailProviderEntry[] {
  return capabilities
    .resolveProviders(EMAIL_SEND_CAPABILITY)
    .flatMap(({ packageName, impl }) => (isEmailConnector(impl) ? [{ packageName, connector: impl }] : []));
}

/**
 * The chosen provider's implementation. Throws the matching
 * `EMAIL_PROVIDER_ERRORS` text for every case that is not "chosen, present,
 * and shaped as needed".
 */
export function resolveChosenEmailConnector(
  capabilities: EmailCapabilitiesPort,
): EmailConnector {
  if (typeof capabilities.resolveChosenProvider !== "function") {
    throw new Error(EMAIL_PROVIDER_ERRORS.hostTooOld);
  }
  const answer = capabilities.resolveChosenProvider(EMAIL_SEND_CAPABILITY);
  if (answer.kind === "none") throw new Error(EMAIL_PROVIDER_ERRORS.none);
  if (answer.kind === "ambiguous") throw new Error(EMAIL_PROVIDER_ERRORS.ambiguous);

  const entry = capabilities
    .resolveProviders(EMAIL_SEND_CAPABILITY)
    .find((provider) => provider.packageName === answer.providerId);
  if (!entry) throw new Error(EMAIL_PROVIDER_ERRORS.notResolved(answer.providerId));
  if (!isEmailConnector(entry.impl)) {
    throw new Error(EMAIL_PROVIDER_ERRORS.wrongShape(answer.providerId, missingMembers(entry.impl)));
  }
  return entry.impl;
}
