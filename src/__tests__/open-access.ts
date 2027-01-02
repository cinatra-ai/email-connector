/** Host services for tests in which every person may use every connector. */
export const openAccess = [{ packageName: "@example/host", impl: { mayUseConnector: async () => ({ allowed: true }) } }];

export const allUsable = async <T>(connectors: readonly T[]): Promise<readonly T[]> => connectors;
