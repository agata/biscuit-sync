import { bindings, defineConfig, exports } from 'cf/config';
import * as entrypoint from './src/index.ts' with { type: 'cf-worker' };

// Opt in explicitly for an email deployment. The default needs no email secrets.
function staging() {
    const host = process.env.SYNC_QA_HOST;
    const id = process.env.SYNC_QA_DATABASE_ID;
    if (!host || !/^sync-qa\.[a-z0-9.-]+$/.test(host) || !id || !/^[0-9a-f-]{36}$/.test(id)) {
        throw Error('QA requires a dedicated sync-qa host and database ID');
    }
    return { host, id };
}

export default defineConfig(({ mode }) => {
    const production = mode === 'production' && process.env.SYNC_PRODUCTION_HOST !== undefined;
    const qa = mode === 'qa' ? staging() : undefined;
    const target = production ? {
        host: process.env.SYNC_PRODUCTION_HOST!, id: process.env.SYNC_PRODUCTION_DATABASE_ID!,
    } : qa;
    if (production && (!/^sync[.][a-z0-9.-]+$/.test(target!.host)
        || !/^[0-9a-f-]{36}$/.test(target!.id))) throw Error('Invalid production domain or D1 ID');
    const email = mode === 'email' || !!target;
    return {
        worker: {
            name: production ? 'biscuit-sync-production' : qa ? 'biscuit-sync-qa' : 'biscuit-sync',
            ...(target ? { domains: [target.host], observability: { enabled: false } } : {}),
            compatibilityDate: '2026-12-01',
            entrypoint,
            workersDev: false,
            previewUrls: false,
            env: {
                DB: bindings.d1(target ? { id: target.id } : { name: 'biscuit-sync' }),
                AUTH_MODE: bindings.text(email ? 'email' : 'device'),
                ...(email ? {
                    MAILER: bindings.sendEmail(),
                    MAIL_FROM: bindings.secret(),
                    TURNSTILE_HOST: bindings.secret(),
                    TURNSTILE_SITE_KEY: bindings.secret(),
                    ADDRESS_KEY: bindings.secret(),
                    CODE_KEY: bindings.secret(),
                    SESSION_KEY: bindings.secret(),
                    TURNSTILE_SECRET: bindings.secret(),
                } : {}),
                ALLOW_REGISTRATION: bindings.text(production && process.env.SYNC_ALLOW_REGISTRATION === 'true' ? 'true' : 'false'),
                SEND_LIMIT: bindings.rateLimit({ namespace: production ? '41801' : qa ? '41701' : '31001', simple: { limit: 6, period: 60 } }),
                VERIFY_LIMIT: bindings.rateLimit({ namespace: production ? '41802' : qa ? '41702' : '31002', simple: { limit: 30, period: 60 } }),
                REFRESH_LIMIT: bindings.rateLimit({ namespace: production ? '41803' : qa ? '41703' : '31003', simple: { limit: 90, period: 60 } }),
            },
            exports: { Room: exports.durableObject({ storage: 'sqlite' }) },
        },
    };
});
