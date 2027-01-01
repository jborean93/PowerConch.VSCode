const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const Module = require('node:module');
const path = require('node:path');
const { beforeEach, test } = require('node:test');

const manifest = require('../package.json');

// The vscode module only exists inside VSCode, this fakes the parts the extension uses.
const registered = {};
const settings = {};
const disposable = { dispose() { } };
const commands = {};
const errors = [];
const vscode = {
    commands: { registerCommand: (name, value) => { commands[name] = value; return disposable; } },
    debug: {
        startDebugging: async (folder, config) => { registered.started = config; return true; },
        registerDebugAdapterTrackerFactory: (type, value) => { registered.tracker = { type, value }; return disposable; },
        registerDebugConfigurationProvider: (type, value) => { registered.config = { type, value }; return disposable; },
        registerDebugAdapterDescriptorFactory: (type, value) => { registered.adapter = { type, value }; return disposable; },
        onDidTerminateDebugSession: (value) => { registered.terminated = value; return disposable; },
        onDidReceiveDebugSessionCustomEvent: (value) => { registered.customEvent = value; return disposable; },
    },
    window: {
        activeTextEditor: undefined,
        /** @type {any} */
        activeTerminal: undefined,
        /** @type {any[]} */
        terminals: [],
        onDidCloseTerminal: () => disposable,
        showErrorMessage: (message) => errors.push(message),
        /** @type {(items: any[]) => Promise<any>} */
        showQuickPick: async (items) => items[0],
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

// What the adapter writes for its processes command, with how it was run.
let listed;
function setProcesses(processes, selected = null) {
    // @ts-ignore
    childProcess.execFile = (file, args, options, callback) => {
        listed = [file, ...args];
        callback(null, JSON.stringify({ processes, selected }), '');
    };
}

function fakeTerminal(name, pid, sent = []) {
    return {
        name,
        processId: Promise.resolve(pid),
        sendText: (...args) => sent.push([pid, ...args]),
        dispose: () => sent.push([pid, 'disposed']),
    };
}

beforeEach(() => {
    delete settings.adapterPath;
    delete settings.pwshPath;
    delete settings.modulePath;
    vscode.window.activeTextEditor = undefined;
    vscode.window.terminals = [];
    vscode.window.activeTerminal = undefined;
    vscode.window.showQuickPick = async (items) => items[0];
    errors.length = 0;
    setProcesses([]);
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

test('attaches to a process that is picked by default, with the pwsh and module of the settings', () => {
    settings.pwshPath = '/opt/pwsh';
    const config = registered.config.value.resolveDebugConfiguration(
        undefined, { type: 'powerconch', request: 'attach', name: 'test' });
    assert.equal(config.processId, '${command:powerconch.pickProcess}');
    assert.equal(config.pwshPath, '/opt/pwsh');
    assert.equal(config.modulePath, path.join(output, 'PowerConch.DAP'));
});

test('leaves the child session of a subprocess alone', async () => {
    const config = { type: 'powerconch', request: 'attach', name: 'pwsh 5', endpoint: 'unix:/tmp/sub', processId: 5 };
    const { internalConsoleOptions, ...first } = registered.config.value.resolveDebugConfiguration(undefined, { ...config });
    assert.deepEqual(first, config);
    assert.deepEqual(
        await registered.config.value.resolveDebugConfigurationWithSubstitutedVariables(undefined, { ...config }), config);
});

test('attaches to the PowerShell the adapter selects in the active terminal', async () => {
    settings.adapterPath = '/opt/powerconch-dap';
    setProcesses([{ processId: 30, name: 'pwsh', commandLine: 'pwsh', parents: [20, 10] }, { processId: 20, name: 'pwsh', commandLine: 'pwsh', parents: [10] }], 30);
    vscode.window.activeTerminal = fakeTerminal('bash', 10);
    assert.equal(await commands['powerconch.pickActiveTerminal'](), '30');
    assert.deepEqual(listed, ['/opt/powerconch-dap', 'processes', '--within', '10']);
});

test('asks when the adapter does not select one in the active terminal, in its order', async () => {
    setProcesses([{ processId: 30, name: 'pwsh', commandLine: 'a', parents: [10] }, { processId: 20, name: 'pwsh', commandLine: 'b', parents: [10] }]);
    vscode.window.activeTerminal = fakeTerminal('fish', 10);
    let asked;
    vscode.window.showQuickPick = async (items) => { asked = items.map((i) => i.found.processId); return items[1]; };
    assert.equal(await commands['powerconch.pickActiveTerminal'](), '20');
    assert.deepEqual(asked, [30, 20]);
});

test('shows an error without a PowerShell in the active terminal', async () => {
    assert.equal(await commands['powerconch.pickActiveTerminal'](), undefined);
    vscode.window.activeTerminal = fakeTerminal('bash', 10);
    await commands['powerconch.attachActiveTerminal']();
    assert.deepEqual(errors, [
        'PowerConch: there is no active terminal',
        "PowerConch: there is no PowerShell 7 process in the terminal 'bash'",
    ]);
});

test('lists the processes in a terminal first', async () => {
    setProcesses([{ processId: 9, name: 'pwsh', commandLine: 'pwsh other', parents: [1] }, { processId: 20, name: 'pwsh', commandLine: 'pwsh', parents: [10] }]);
    vscode.window.terminals = [fakeTerminal('fish', 10)];
    let labels;
    vscode.window.showQuickPick = async (items) => { labels = items.map((i) => `${i.label} ${i.description}`); return undefined; };
    assert.equal(await commands['powerconch.pickProcess'](), undefined);
    assert.deepEqual(labels, ['$(terminal) fish 20', 'pwsh 9']);
});

test('prompts in the terminal of the process, types its key there and leaves it open', async () => {
    const sent = [];
    setProcesses([{ processId: 20, name: 'pwsh', commandLine: 'pwsh', parents: [10] }]);
    vscode.window.terminals = [fakeTerminal('other', 5, sent), fakeTerminal('PowerConch', 10, sent)];
    const configuration = await registered.config.value.resolveDebugConfigurationWithSubstitutedVariables(
        undefined, { type: 'powerconch', request: 'attach', name: 'test', processId: '20' });
    assert.equal(configuration.terminalPrompt, true);

    const session = { id: 'attached', configuration };
    registered.tracker.value.createDebugAdapterTracker(session);
    await registered.customEvent({ event: 'powerconch/sendKeyPress', session });
    registered.terminated(session);
    await registered.adapter.value.createDebugAdapterDescriptor({ configuration: { request: 'launch' } });
    assert.deepEqual(sent, [[10, 'p', false]]);
});

test('does not prompt in a terminal that is not one of VSCode', async () => {
    setProcesses([{ processId: 20, name: 'pwsh', commandLine: 'pwsh', parents: [10] }]);
    const config = await registered.config.value.resolveDebugConfigurationWithSubstitutedVariables(
        undefined, { type: 'powerconch', request: 'attach', name: 'test', processId: 20 });
    assert.equal(config.terminalPrompt, false);
});
