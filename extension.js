// A development only extension that debugs scripts with the PowerConch.DAP
// debug adapter and module built in the PowerConch.DAP folder next to this one. VSCode runs the adapter over stdio,
// it starts the pwsh running the script itself, in a terminal through the
// runInTerminal request or as a hidden process for the internalConsole.
const vscode = require('vscode');
const path = require('path');

// The title the debug adapter gives its runInTerminal requests.
const TERMINAL_TITLE = 'PowerConch';

function activate(context) {
    // The shell pid of the terminal of each running session and of the
    // sessions that ended, their terminal is closed before the next launch.
    // VSCode would otherwise reuse it and type the next launch command,
    // escaped for the default shell, into the pwsh still at its prompt.
    const sessionTerminals = new Map();
    const endedTerminals = new Set();

    context.subscriptions.push(
        vscode.debug.registerDebugAdapterTrackerFactory('powerconch', {
            createDebugAdapterTracker(session) {
                let runInTerminalSeq;
                return {
                    onDidSendMessage(m) {
                        if (m.type === 'request' && m.command === 'runInTerminal') {
                            runInTerminalSeq = m.seq;
                        }
                    },
                    onWillReceiveMessage(m) {
                        if (m.type === 'response' && m.command === 'runInTerminal' && m.request_seq === runInTerminalSeq && m.success) {
                            const pid = m.body?.shellProcessId ?? m.body?.processId;
                            if (pid) {
                                sessionTerminals.set(session.id, pid);
                            }
                        }
                    },
                };
            },
        }),
        vscode.debug.onDidTerminateDebugSession((session) => {
            const pid = sessionTerminals.get(session.id);
            if (pid) {
                sessionTerminals.delete(session.id);
                endedTerminals.add(pid);
            }
        }),
        // The stopped prompt in the terminal waits for a key once the client resumes the script, a key ends it. A
        // child session's pwsh runs in its parent's terminal.
        vscode.debug.onDidReceiveDebugSessionCustomEvent(async (e) => {
            if (e.event !== 'powerconch/sendKeyPress') {
                return;
            }
            let session = e.session;
            while (session && !sessionTerminals.has(session.id)) {
                session = session.parentSession;
            }
            const pid = session && sessionTerminals.get(session.id);
            for (const terminal of vscode.window.terminals) {
                if (pid && await terminal.processId === pid) {
                    // A printable key like PowerShell's extension sends, PSReadLine drops it.
                    terminal.sendText('p', false);
                    return;
                }
            }
        }),
        vscode.window.onDidCloseTerminal(async (terminal) => {
            // A pid can be reused by another process once its terminal is gone.
            endedTerminals.delete(await terminal.processId);
        }),
        vscode.debug.registerDebugConfigurationProvider('powerconch', {
            // F5 on a script without a launch.json.
            resolveDebugConfiguration(folder, config) {
                if (!config.type && !config.request && !config.name) {
                    const editor = vscode.window.activeTextEditor;
                    if (!editor || editor.document.languageId !== 'powershell') {
                        return config;
                    }
                    config.type = 'powerconch';
                    config.request = 'launch';
                    config.name = 'PowerConch: Launch Current File';
                    config.script = '${file}';
                }
                // The script's output is in the terminal, the default, keep the Debug Console from taking over the panel.
                if (config.console !== 'internalConsole' && config.internalConsoleOptions === undefined) {
                    config.internalConsoleOptions = 'neverOpen';
                }
                // The adapter starts the pwsh, an attach is to one that is already running.
                if (config.request === 'launch') {
                    const settings = vscode.workspace.getConfiguration('powerconch');
                    config.pwshPath ||= settings.get('pwshPath') || 'pwsh';
                    config.modulePath ||= settings.get('modulePath') || path.join(buildOutput(context), 'PowerConch.DAP');
                }
                return config;
            },
        }),
        vscode.debug.registerDebugAdapterDescriptorFactory('powerconch', {
            async createDebugAdapterDescriptor() {
                // Before the adapter sends runInTerminal so VSCode starts a fresh terminal.
                await closeEndedTerminals(endedTerminals);

                const settings = vscode.workspace.getConfiguration('powerconch');
                const binary = process.platform === 'win32' ? 'powerconch-dap.exe' : 'powerconch-dap';
                return new vscode.DebugAdapterExecutable(
                    settings.get('adapterPath') || path.join(buildOutput(context), 'adapter', binary));
            },
        }),
    );
}

// The build output of the PowerConch.DAP folder next to this one.
function buildOutput(context) {
    return path.join(context.extensionPath, '..', 'PowerConch.DAP', 'output');
}

// Closes the terminals of sessions that ended and waits for them to close.
async function closeEndedTerminals(endedTerminals) {
    const closing = [];
    for (const terminal of vscode.window.terminals) {
        const pid = await terminal.processId;
        if (terminal.name === TERMINAL_TITLE && endedTerminals.has(pid)) {
            endedTerminals.delete(pid);
            closing.push(waitForClose(terminal));
            terminal.dispose();
        }
    }
    await Promise.all(closing);
}

function waitForClose(terminal) {
    return new Promise((resolve) => {
        const timer = setTimeout(done, 2000);
        const sub = vscode.window.onDidCloseTerminal((t) => t === terminal && done());
        function done() {
            clearTimeout(timer);
            sub.dispose();
            resolve();
        }
    });
}

function deactivate() { }

module.exports = { activate, deactivate };
