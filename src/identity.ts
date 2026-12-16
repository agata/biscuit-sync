// Shared by the importer and the Worker. Never merge plus aliases or dots.
export function normalizeAddress(value: unknown): string | undefined {
    if (typeof value !== 'string' || /[\r\n]/.test(value)) return;
    const email = value.trim().toLowerCase();
    if (email.length > 254) return;
    const parts = email.split('@');
    if (parts.length !== 2 || !parts[0] || parts[0].length > 64
        || !/^[a-z0-9.!#$%&'*+/=?^_\x60{|}~-]+$/.test(parts[0])
        || parts[0].startsWith('.') || parts[0].endsWith('.') || parts[0].includes('..')) return;
    const labels = parts[1].split('.');
    if (labels.length < 2 || labels.some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) return;
    return email;
}

const utf8 = new TextEncoder();
export function hex(bytes: Uint8Array) {
    return Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
}
export async function hash(value: string) {
    return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', utf8.encode(value))));
}
export async function mac(secret: string, message: string) {
    const key = await crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8.encode(message))));
}
export const addressInput = (email: string) => 'address-v1:' + email;
export const addressKey = (secret: string, email: string) => mac(secret, addressInput(email));

export async function authentic(secret: string, message: string, signature: string) {
    if (!/^[a-f0-9]{64}$/.test(signature)) return false;
    const key = await crypto.subtle.importKey('raw', utf8.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const bytes = Uint8Array.from(signature.match(/../g)!, pair => parseInt(pair, 16));
    return crypto.subtle.verify('HMAC', key, bytes, utf8.encode(message));
}
