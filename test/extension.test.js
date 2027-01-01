const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const { beforeEach, test } = require('node:test');

const manifest = require('../package.json');

// The vscode module only exists inside VSCode, this fakes the parts the extension uses.
const registered = {};
const settings = {};
const disposable = { dispose() { } };
const vscode = {
    debug: {
        registerDebugAdapterTrackerFactory: (type, value) => { registered.tracker = { type, value }; return disposable; },
        registerDebugConfigurationProvider: (type, value) => { registered.config = { type, value }; return disposable; },
        registerDebugAdapterDescriptorFactory: (type, value) => { registered.adapter = { type, value }; return disposable; },
        onDidTerminateDebugSession: () => disposable,
        onDidReceiveDebugSessionCustomEvent: (value) => { registered.customEvent = value; return disposable; },
    },
    window: {
        activeTextEditor: undefined,
        terminals: [],
        onDidCloseTerminal: () => disposable,
    },
    workspace: { getConfiguration: () => ({ get: (name) => settings[name] }) },
    DebugAdapterExecutable: class {
        constructor(command, args) {
            this.command = command;
            this.args = args;
        }
    },
};

const load = Module._load;
Module._load = (request, ...rest) => request === 'vscode' ? vscode : load(request, ...rest);
const extension = require('../extension');

const extensionPath = path.join(path.sep, 'ext', 'PowerConch.VSCode');
const output = path.join(path.sep, 'ext', 'PowerConch.DAP', 'output');

beforeEach(() => {
    delete settings.adapterPath;
    delete settings.pwshPath;
    delete settings.modulePath;
    vscode.window.activeTextEditor = undefined;
    vscode.window.terminals = [];
    extension.activate({ subscriptions: [], extensionPath });
});

test('registers the debug type in package.json', () => {
    const type = manifest.contributes.debuggers[0].type;
    for (const name of ['tracker', 'config', 'adapter']) {
        assert.equal(registered[name].type, type);
    }
});

test('launches the current PowerShell file without a launch.json', () => {
    vscode.window.activeTextEditor = { document: { languageId: 'powershell' } };
    assert.deepEqual(registered.config.value.resolveDebugConfiguration(undefined, {}), {
        type: 'powerconch',
        request: 'launch',
        name: 'PowerConch: Launch Current File',
        script: '${file}',
        internalConsoleOptions: 'neverOpen',
        pwshPath: 'pwsh',
        modulePath: path.join(output, 'PowerConch.DAP'),
    });
});

test('ignores other files without a launch.json', () => {
    vscode.window.activeTextEditor = { document: { languageId: 'python' } };
    assert.deepEqual(registered.config.value.resolveDebugConfiguration(undefined, {}), {});
});

test('leaves the Debug Console alone for the internalConsole', () => {
    const config = { type: 'powerconch', request: 'launch', name: 'test', console: 'internalConsole' };
    assert.deepEqual(registered.config.value.resolveDebugConfiguration(undefined, { ...config }).internalConsoleOptions, undefined);
});

test('starts the built adapter by default', async () => {
    const adapter = await registered.adapter.value.createDebugAdapterDescriptor();
    const binary = process.platform === 'win32' ? 'powerconch-dap.exe' : 'powerconch-dap';
    assert.equal(adapter.command, path.join(output, 'adapter', binary));
});

test('starts the adapter in the settings', async () => {
    settings.adapterPath = '/opt/powerconch-dap';
    const adapter = await registered.adapter.value.createDebugAdapterDescriptor();
    assert.equal(adapter.command, '/opt/powerconch-dap');
});

test('launches with the pwsh and module of the configuration, then the settings', () => {
    const resolve = (config) => {
        const { pwshPath, modulePath } = registered.config.value.resolveDebugConfiguration(
            undefined, { type: 'powerconch', request: 'launch', name: 'test', ...config });
        return { pwshPath, modulePath };
    };
    assert.deepEqual(resolve({}), { pwshPath: 'pwsh', modulePath: path.join(output, 'PowerConch.DAP') });
    settings.pwshPath = '/opt/pwsh';
    settings.modulePath = '/opt/module';
    assert.deepEqual(resolve({}), { pwshPath: '/opt/pwsh', modulePath: '/opt/module' });
    assert.deepEqual(resolve({ pwshPath: 'other', modulePath: 'mine' }), { pwshPath: 'other', modulePath: 'mine' });
});

test('does not add a pwsh or module to an attach', () => {
    const config = registered.config.value.resolveDebugConfiguration(
        undefined, { type: 'powerconch', request: 'attach', name: 'test', port: 5678 });
    assert.equal('pwshPath' in config || 'modulePath' in config, false);
});

test('sends the key press of a child session to its parent terminal', async () => {
    const sent = [];
    const terminal = (pid) => ({ processId: Promise.resolve(pid), sendText: (...args) => sent.push([pid, ...args]) });
    vscode.window.terminals = [terminal(1), terminal(2)];

    const parent = { id: 'parent' };
    const tracker = registered.tracker.value.createDebugAdapterTracker(parent);
    tracker.onDidSendMessage({ type: 'request', command: 'runInTerminal', seq: 5 });
    tracker.onWillReceiveMessage({
        type: 'response', command: 'runInTerminal', request_seq: 5, success: true, body: { shellProcessId: 2 },
    });
    await registered.customEvent({ event: 'powerconch/sendKeyPress', session: { id: 'child', parentSession: parent } });
    assert.deepEqual(sent, [[2, 'p', false]]);
});
