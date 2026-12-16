// Only load a trusted local checkout, in a dedicated process with synthetic inputs.
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { createRequire } = require('node:module');
const fromApp = createRequire(resolve(process.env.BISCUIT_SOURCE, 'package.json'));
const ts = fromApp('typescript');
global.window = { navigator: { languages: ['ja'] } };
require.extensions['.ts'] = (module, filename) => module._compile(ts.transpileModule(readFileSync(filename, 'utf8'), {
    fileName: filename, compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
}).outputText, filename);

const sync = fromApp('./ts/renderer/utils/SyncState.ts');
const { initTabGroupList } = fromApp('./ts/renderer/states/ITabGroup.ts');
const local = { groupList: structuredClone(initTabGroupList) };
const settings = local.groupList.settings;
settings.downloads.location = 'machine-only';
settings.sitePermissions.sites = [{ origin: 'https://example.invalid', audio: true, video: false }];
settings.notifications.muted = true;
if (process.argv[2] === 'create') {
    local.groupList.tabGroups = [{
        id: 'work', name: '仕事', shared: true, opened: true,
        tabs: [{
            id: 'first', appId: 'generic', name: '設計', notification: true,
            settings: { entryPointUrl: 'https://example.invalid/' }, childTabs: [{ id: 'private' }],
        }],
    }];
} else {
    const remote = JSON.parse(readFileSync(0, 'utf8'));
    const restored = sync.mergeSyncableState(local, remote);
    assert.ok(sync.hasSameSyncableWorkspace(sync.extractSyncableWorkspace(restored), remote.workspace));
    assert.equal(restored.groupList.settings.downloads.location, 'machine-only');
    assert.deepEqual(restored.groupList.settings.sitePermissions, settings.sitePermissions);
    assert.equal(restored.groupList.settings.notifications.muted, true);
    const tab = restored.groupList.tabGroups[0].tabs[0];
    assert.equal(tab.name, process.argv[2] === 'edit' ? '設計' : '設計・更新済み');
    assert.deepEqual(tab.childTabs, []);
    tab.name = '設計・更新済み';
    local.groupList = restored.groupList;
}
process.stdout.write(sync.serializeSyncableWorkspace(sync.extractSyncableWorkspace(local)));
