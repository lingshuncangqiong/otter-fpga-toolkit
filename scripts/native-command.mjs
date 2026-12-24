import fs from 'node:fs';
import path from 'node:path';
import {spawnSync} from 'node:child_process';

// Resolve known .cmd wrappers to a literal executable/argv. Never execute a shell string.
export function nativeInvocation(command, args, platform = process.platform, env = process.env) {
    if (platform !== 'win32' && !/\.cmd$/i.test(command)) return {command, args};
    let entry = command;
    if (!path.isAbsolute(entry)) {
        const search = (env.PATH || env.Path || '').split(path.delimiter);
        const names = /\.(cmd|exe)$/i.test(entry) ? [entry] : [`${entry}.exe`, `${entry}.cmd`];
        entry = search.flatMap(dir => names.map(name => path.join(dir, name))).find(file => fs.existsSync(file));
        if (!entry) throw new Error(`native command not found: ${command}`);
    }
    if (/\.exe$/i.test(entry)) return {command: entry, args};
    if (!/\.cmd$/i.test(entry)) throw new Error(`unsupported native entry: ${entry}`);
    const text = fs.readFileSync(entry, 'utf8').replaceAll('\r\n', '\n');
    const directory = path.dirname(entry);
    const resolve = relative => path.resolve(directory, ...relative.split(/[\\/]+/));
    // npm cmd-shim: final invocation uses _prog=node, dp0 is the shim directory.
    const npm = text.match(/"%_prog%"\s+"%dp0%[\\/]([^"\r\n]+\.[cm]?js)"\s+%\*\s*$/i);
    if (npm && /SET\s+"_prog=node"/i.test(text) && /SET\s+dp0=%~dp0/i.test(text)) {
        const script = resolve(npm[1]);
        if (!fs.statSync(script).isFile()) throw new Error(`missing npm shim target: ${script}`);
        const node = path.join(directory, 'node.exe');
        return {command: fs.existsSync(node) ? node : process.execPath, args: [script, ...args]};
    }
    // Official VS Code code.cmd uses Electron's Node mode and its adjacent cli.js.
    const code = text.match(/^"%~dp0([^"\r\n]+\.exe)"\s+"%~dp0([^"\r\n]+cli\.js)"\s+%\*\s*$/im);
    if (code && /^set ELECTRON_RUN_AS_NODE=1\s*$/im.test(text)) {
        const binary = resolve(code[1]), script = resolve(code[2]);
        if (!fs.statSync(binary).isFile() || !fs.statSync(script).isFile()) throw new Error('missing VS Code shim target');
        return {command: binary, args: [script, ...args], env: {...env, ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: ''}};
    }
    throw new Error(`unrecognized .cmd shim; preserved, not executed: ${entry}`);
}

export function runNative(command, args, options = {}) {
    const invocation = nativeInvocation(command, args);
    return spawnSync(invocation.command, invocation.args, {...options, ...(invocation.env ? {env: invocation.env} : {})});
}
