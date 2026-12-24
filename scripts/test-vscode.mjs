import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';
import {nativeInvocation, runNative} from './native-command.mjs';
import cleanup from './owned-output.cjs';
import archive from '../tests/helpers/vsix-archive.cjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let codeBinary = process.env.OTTER_RTL_CODING_VSCODE || 'code';
if (!process.env.OTTER_RTL_CODING_VSCODE && process.platform === 'win32') {
    const defaultLocalPath = path.join(process.env.LOCALAPPDATA || '', 'Programs/Microsoft VS Code/Code.exe');
    if (fs.existsSync(defaultLocalPath)) codeBinary = defaultLocalPath;
}

function requireExitStatus(result, label) {
    if (result.error) throw result.error;
    if (result.signal || !Number.isInteger(result.status)) {
        throw new Error(`${label} terminated without an exit code (${result.signal || 'unknown'})`);
    }
    return result.status;
}

const rawArgs = process.argv.slice(2);
const releaseMode = rawArgs.includes('--release');
const platform = `${process.platform}-${process.arch}`;
if (!['linux-x64', 'win32-x64'].includes(platform)) {
    throw new Error(`VS Code host test does not supply a ${platform} test package`);
}
// 每次测试当前源码，不把上次遗留的 staging 当成最新构建；只构建当前平台。
const pkgArgs = [path.join(root, 'scripts/package.mjs'), ...(releaseMode ? ['--release'] : []), platform];
const pkg = spawnSync(process.execPath, pkgArgs, {cwd: root, stdio: 'inherit'});
const packageStatus = requireExitStatus(pkg, 'VSIX packaging');
if (packageStatus !== 0) {
    process.exitCode = packageStatus;
} else {
    const testPath = path.join(root, 'tests/vscode/windows-full-host.js');
    const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-vscode-test-'));
    const userData = path.join(temporary, 'user');
    const extDir = path.join(temporary, 'extensions');
    try {
        const editor = JSON.parse(fs.readFileSync(path.join(root, 'editors/vscode/package.json'), 'utf8'));
        const packaged = JSON.parse(fs.readFileSync(path.join(root, 'out', `vsix-version-${platform}.json`), 'utf8'));
        const artifact = path.join(root, 'out', packaged.artifact || `${editor.name}-${packaged.version}-${platform}-test.vsix`);
        const extracted = path.join(temporary, 'package');
        fs.mkdirSync(extracted);
        archive.extractArchive(artifact, extracted);
        const devPath = path.join(extracted, 'extension');
        const resultFile = path.join(temporary, 'host-result.json');
        // code.cmd is a launch CLI and may return before the tests. Run its actual
        // Electron executable, keeping Node-mode variables out of the test host.
        const invocation = nativeInvocation(codeBinary, []);
        const hostBinary = invocation.env?.ELECTRON_RUN_AS_NODE === '1' ? invocation.command : codeBinary;
        const hostEnv = {...process.env, OTTER_RTL_CODING_HOST_RESULT: resultFile};
        delete hostEnv.ELECTRON_RUN_AS_NODE;
        delete hostEnv.VSCODE_DEV;
        const args = [
            `--extensionDevelopmentPath=${devPath}`,
            `--extensionTestsPath=${testPath}`,
            `--user-data-dir=${userData}`,
            `--extensions-dir=${extDir}`,
            '--no-sandbox',
            '--disable-gpu',
            '--disable-updates'
        ];
        console.log(`Running real VS Code host test with ${hostBinary}...`);
        const run = runNative(hostBinary, args, {cwd: root, env: hostEnv, stdio: 'inherit', timeout: 60000});
        // 不在 try 中 process.exit()；成功、失败和异常都必须经过 finally。
        process.exitCode = requireExitStatus(run, 'VS Code host');
        if (process.exitCode === 0) {
            if (!fs.existsSync(resultFile)) throw new Error('VS Code host exited without completing the test assertions');
            const receipt = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
            if (receipt.status !== 'PASS' || typeof receipt.extensionPath !== 'string'
                || path.relative(devPath, receipt.extensionPath) !== '') {
                throw new Error(`VS Code host did not pass against the extracted VSIX: ${receipt.error || receipt.status}`);
            }
            console.log(`VSCODE_HOST=PASS ${receipt.extensionId}`);
        }
    } finally {
        try {
            cleanup.removeOwnedDirectory(temporary, os.tmpdir(), {prefix: 'otter-vscode-test-', maxRetries: 5, retryDelay: 200});
        } catch (error) {
            // 不清理其他进程或用户目录。文件仍被占用时明确给出残留位置。
            console.warn(`Temporary profile cleanup incomplete: ${temporary}: ${error.message}`);
        }
    }
}
