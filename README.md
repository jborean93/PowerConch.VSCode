# PowerConch development extension

A development only VSCode extension that debugs with the debug adapter and module built in the `PowerConch.DAP` folder next to this one, set `powerconch.adapterPath` and `powerconch.modulePath` if they are somewhere else.

1. Build both with `pwsh -File ./build.ps1` in `PowerConch.DAP`
2. Open this folder in VSCode and run the `Run PowerConch Extension` launch configuration
   (`.vscode/settings.json` turns off `debug.javascript.enableNetworkView`, with it on the extension host aborts at startup with `Cannot toggle network tracking`. Open that folder itself so the setting applies)
3. In the new window, which opens `example`, run the `PowerConch: hello.ps1` configuration, or `PowerConch: hello.ps1 (Debug Console)` for the `internalConsole`
   Pick the configuration in the Run and Debug view rather than pressing F5 on the file, F5 without a configuration uses the default debugger for `.ps1` files which is the PowerShell extension when it is installed.
   `Run PowerConch Extension (no other extensions)` starts the window with every other extension disabled so nothing else handles `.ps1` files.

To attach to an open PowerShell 7.4+:

- `PowerConch: Attach to Active Terminal`, as a command or a configuration, debugs the PowerShell in the terminal that was last used. With `pwsh` nested in another `pwsh` it is the innermost, it asks when they are not nested, like with one started in the background
- `PowerConch: Attach to Process` asks for any PowerShell process, those in a terminal of VSCode are first

Stopping at a breakpoint in a terminal of VSCode shows a prompt there, set `terminalPrompt` to `false` in the configuration to not have it.
To attach over a port instead, import the module from `PowerConch.DAP/output/PowerConch.DAP` in it, run `Start-ConchDebugSession 5678` and then the `PowerConch: Attach` configuration.

The `powerconch.pwshPath` and `powerconch.modulePath` settings choose the PowerShell and module to use, a launch configuration can set its own with `pwshPath` and `modulePath`.

Each launch gets a fresh PowerShell terminal, the extension closes the terminal of a finished session before the next one starts.
VSCode would otherwise reuse it and type the next launch command, escaped for the default shell, into the PowerShell prompt left there.

## Validation

CI runs these, `npm run package` writes the vsix to `dist`:

```
npm ci
npm run check
npm run test:unit
npm run package
```
