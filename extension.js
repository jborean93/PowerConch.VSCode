// A development only extension that debugs scripts with the PowerConch.DAP
// debug adapter and module built in the PowerConch.DAP folder next to this one. VSCode runs the adapter over stdio,
// it starts the pwsh running the script itself, in a terminal through the
// runInTerminal request or as a hidden process for the internalConsole.
const vscode = require('vscode');
const childProcess = require('child_process');
const path = require('path');

// The title the debug adapter gives its runInTerminal requests.
const TERMINAL_TITLE = 'PowerConch';

function activate(context) {
    // The shell pid of the terminal each process picked to attach to runs in, undefined when it is not in one.
    const pickedTerminals = new Map();
    // The shell pid of the terminal of each running session and of the
    // sessions that ended, their terminal is closed before the next launch.
    // VSCode would otherwise reuse it and type the next launch command,
    // escaped for the default shell, into the pwsh still at its prompt.
    const sessionTerminals = new Map();
    const endedTerminals = new Set();

    context.subscriptions.push(
        vscode.debug.registerDebugAdapterTrackerFactory('powerconch', {
            createDebugAdapterTracker(session) {
                if (session.configuration?.__terminalPid) {
                    sessionTerminals.set(session.id, session.configuration.__terminalPid);
                }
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
                // The terminal of a process that was attached to is the user's.
                if (session.configuration?.request !== 'attach') {
                    endedTerminals.add(pid);
                }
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
                if (config.request === 'attach' && config.port === undefined && !config.unixSocketPath && !config.endpoint) {
                    config.processId ||= '${command:powerconch.pickProcess}';
                    // A hidden pwsh makes the process listen with the module.
                    const settings = vscode.workspace.getConfiguration('powerconch');
                    config.pwshPath ||= settings.get('pwshPath') || 'pwsh';
                    config.modulePath ||= settings.get('modulePath') || path.join(buildOutput(context), 'PowerConch.DAP');
                }
                return config;
            },
            // The process id is known now. The prompt needs a key typed in the terminal, only one of VSCode can get it.
            async resolveDebugConfigurationWithSubstitutedVariables(folder, config) {
                if (config.request !== 'attach' || !config.processId || config.endpoint) {
                    return config;
                }
                const pid = Number(config.processId);
                if (!pickedTerminals.has(pid)) {
                    try {
                        const found = (await listProcesses(context)).processes.find((p) => p.processId === pid);
                        pickedTerminals.set(pid, found && findTerminal(found, await getTerminals())?.pid);
                    } catch {
                        // The attach has the error to show.
                    }
                }
                config.__terminalPid = pickedTerminals.get(pid);
                // The terminal can be gone and the pid used again by the next attach.
                pickedTerminals.delete(pid);
                config.terminalPrompt ??= config.__terminalPid !== undefined;
                return config;
            },
        }),
        vscode.commands.registerCommand('powerconch.pickProcess', () => showErrors(async () => {
            const terminals = await getTerminals();
            return pickProcess((await listProcesses(context)).processes, terminals, pickedTerminals);
        })),
        vscode.commands.registerCommand('powerconch.pickActiveTerminal', () => showErrors(() => pickActiveTerminal(context, pickedTerminals))),
        vscode.commands.registerCommand('powerconch.attachActiveTerminal', () => showErrors(async () => {
            const processId = await pickActiveTerminal(context, pickedTerminals);
            if (processId) {
                await vscode.debug.startDebugging(vscode.workspace.workspaceFolders?.[0], {
                    type: 'powerconch',
                    request: 'attach',
                    name: 'PowerConch: Attach to Active Terminal',
                    processId,
                });
            }
        })),
        vscode.debug.registerDebugAdapterDescriptorFactory('powerconch', {
            async createDebugAdapterDescriptor(session) {
                // Before the adapter sends runInTerminal so VSCode starts a fresh terminal. An attach can be to the
                // pwsh at the prompt of one.
                if (session?.configuration?.request !== 'attach') {
                    await closeEndedTerminals(endedTerminals);
                }

                return new vscode.DebugAdapterExecutable(adapterPath(context));
            },
        }),
    );
}

// Shows why a command failed, its result is then undefined which cancels the debug session it is for.
async function showErrors(action) {
    try {
        return await action();
    } catch (e) {
        vscode.window.showErrorMessage(`PowerConch: ${e.message}`);
        return undefined;
    }
}

// The PowerShell processes the adapter can attach to. Within a process id it is only those run in it, like the shell of a
// terminal, with the selected one when there is no need to ask.
function listProcesses(context, within) {
    return new Promise((resolve, reject) => {
        childProcess.execFile(
            adapterPath(context),
            ['processes', ...(within ? ['--within', `${within}`] : [])],
            { timeout: 30000, windowsHide: true },
            (error, stdout, stderr) => {
                if (error) {
                    reject(new Error(`failed to list the PowerShell processes: ${stderr?.trim() || error.message}`));
                    return;
                }
                try {
                    resolve(JSON.parse(stdout));
                } catch (e) {
                    reject(new Error(`failed to read the PowerShell processes: ${e.message}`));
                }
            });
    });
}

// The open terminals with the pid of their shell.
async function getTerminals() {
    const terminals = await Promise.all(
        vscode.window.terminals.map(async (terminal) => ({ name: terminal.name, pid: await terminal.processId })));
    return terminals.filter((t) => t.pid);
}

// The terminal the process runs in, its shell can be the process or what started it.
function findTerminal(found, terminals) {
    return terminals.find((t) => t.pid === found.processId || found.parents.includes(t.pid));
}

// Asks for one of the processes, those in a terminal first, and returns its pid as the string a variable must be.
async function pickProcess(processes, terminals, pickedTerminals) {
    if (processes.length === 0) {
        throw new Error('there is no PowerShell process to attach to');
    }
    const items = processes.map((found) => {
        const terminal = findTerminal(found, terminals);
        return {
            label: terminal ? `$(terminal) ${terminal.name}` : found.name,
            description: `${found.processId}`,
            detail: found.commandLine,
            found,
            terminal,
        };
    });
    items.sort((a, b) => Number(!a.terminal) - Number(!b.terminal));
    /** @type {any} */
    const picked = await vscode.window.showQuickPick(items, {
        placeHolder: 'The PowerShell process to attach to',
        matchOnDescription: true,
        matchOnDetail: true,
    });
    return picked && rememberProcess(picked.found, picked.terminal, pickedTerminals);
}

// The pid of the PowerShell in the active terminal, asks when the adapter cannot tell which one reads it.
async function pickActiveTerminal(context, pickedTerminals) {
    const active = vscode.window.activeTerminal;
    const pid = await active?.processId;
    if (!active || !pid) {
        throw new Error('there is no active terminal');
    }
    const terminal = { name: active.name, pid };
    const { processes, selected } = await listProcesses(context, pid);
    if (processes.length === 0) {
        throw new Error(`there is no PowerShell 7 process in the terminal '${active.name}'`);
    }
    const found = processes.find((p) => p.processId === selected);
    return found ? rememberProcess(found, terminal, pickedTerminals) : pickProcess(processes, [terminal], pickedTerminals);
}

function rememberProcess(found, terminal, pickedTerminals) {
    pickedTerminals.set(found.processId, terminal?.pid);
    return `${found.processId}`;
}

function adapterPath(context) {
    const binary = process.platform === 'win32' ? 'powerconch-dap.exe' : 'powerconch-dap';
    return vscode.workspace.getConfiguration('powerconch').get('adapterPath') || path.join(buildOutput(context), 'adapter', binary);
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
