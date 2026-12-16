export function productionTarget(env: Record<string, string | undefined>) {
    // With no production variables, the default build is for device tokens.
    const { SYNC_PRODUCTION_HOST: host, SYNC_PRODUCTION_DATABASE_ID: id, SYNC_ALLOW_REGISTRATION: registration } = env;
    if (host === undefined && id === undefined && registration === undefined) return undefined;
    if (!host || !/^sync[.][a-z0-9.-]+$/.test(host)
        || !id || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)
        || (registration !== undefined && !['true', 'false'].includes(registration))) {
        throw Error('Invalid or incomplete production configuration');
    }
    return { host, id, registration: registration === 'true' };
}
