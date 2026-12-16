// JSON境界での検査。アプリ固有の設定値やアプリIDの解釈はクライアントが担う。
export const MAX_BYTES = 1_500_000;
export function record(x: unknown): x is Record<string, unknown> {
    return !!x && typeof x === 'object' && !Array.isArray(x);
}
function hasId(x: unknown): x is string {
    return typeof x === 'string' && x.length > 0;
}
function only(value: Record<string, unknown>, keys: string[]) {
    return Object.keys(value).every(key => keys.includes(key));
}
function webAddress(value: unknown): boolean {
    if (value === undefined) return true;
    if (typeof value !== 'string') return false;
    try {
        const url = new URL(value);
        return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password;
    } catch { return false; }
}
function safeKeys(value: unknown): boolean {
    const pending = [value];
    while (pending.length) {
        const item = pending.pop();
        if (!item || typeof item !== 'object') continue;
        for (const [key, child] of Object.entries(item)) {
            if (key === '__proto__' || key === 'prototype' || key === 'constructor') return false;
            pending.push(child);
        }
    }
    return true;
}
export function validWorkspace(value: unknown): boolean {
    if (!safeKeys(value)) return false;
    if (!record(value) || !only(value, ['settings', 'tabGroups']) || !Array.isArray(value.tabGroups) || !record(value.settings)) return false;
    const settings = value.settings;
    const synced = ['generals', 'notifications', 'shortcuts', 'extensions'];
    if (!only(settings, synced) || !synced.every(k => record(settings[k]))) return false;
    const notifications = settings.notifications;
    if (!record(notifications) || !only(notifications, ['asNumber'])
        || ('asNumber' in notifications && typeof notifications.asNumber !== 'boolean')) return false;
    const groups = new Set<string>();
    const tabs = new Set<string>();
    for (const group of value.tabGroups) {
        if (!record(group) || !only(group, ['id', 'name', 'shared', 'tabs'])
            || !hasId(group.id) || groups.has(group.id) || typeof group.name !== 'string'
            || typeof group.shared !== 'boolean' || !Array.isArray(group.tabs)) return false;
        groups.add(group.id);
        for (const tab of group.tabs) {
            if (!record(tab) || !only(tab, ['id', 'appId', 'name', 'notification', 'settings'])
                || !hasId(tab.id) || tabs.has(tab.id) || !hasId(tab.appId)
                || typeof tab.notification !== 'boolean' || !record(tab.settings)
                || (tab.appId === 'generic' && !tab.settings.entryPointUrl)
                || !webAddress(tab.settings.entryPointUrl) || !webAddress(tab.settings.url)
                || (tab.name !== undefined && typeof tab.name !== 'string')) return false;
            tabs.add(tab.id);
        }
    }
    return true;
}
