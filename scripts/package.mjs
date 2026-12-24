import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {createRequire} from 'node:module';
import {spawnSync} from 'node:child_process';
import cleanup from './owned-output.cjs';
import {testPackageVersion} from './vsix-version.mjs';
import {
    PUBLIC_EDITOR_ROOT_FILES,
    PUBLIC_EDITOR_STRIP_FROM_SUBDIR,
    PUBLIC_VSIX_ENTRIES,
    VSIX_PLATFORMS
} from '../packaging/public-vsix.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputRoot = path.resolve(process.env.OTTER_CODING_BUILD_DIR || path.join(root, 'out'));
const rawArgs = process.argv.slice(2);
const releaseMode = rawArgs.includes('--release');
const targets = rawArgs.filter(arg => arg !== '--release');

if (targets.some(target => !VSIX_PLATFORMS.includes(target))) {
    throw new Error(`VSIX 目标只支持 ${VSIX_PLATFORMS.join(', ')}（可选 --release）`);
}

const require = createRequire(import.meta.url);
const vscePackage = require.resolve('@vscode/vsce/package.json');
const vsce = path.join(path.dirname(vscePackage), JSON.parse(fs.readFileSync(vscePackage, 'utf8')).bin.vsce);
const copyEntry = (source, targetRoot) => {
    const srcPath = path.join(root, source);
    const dstPath = path.join(targetRoot, source);
    fs.mkdirSync(path.dirname(dstPath), {recursive: true});
    fs.cpSync(srcPath, dstPath, {recursive: true});
};

function retainLinuxParserMode(file) {
    // NTFS chmod cannot supply Unix execute bits to VSCE. Set only the parser's
    // central-directory attributes; compressed bytes, CRC and sizes stay intact.
    const zip = fs.readFileSync(file);
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    if (end < 0 || zip.readUInt16LE(end + 10) === 0xffff) throw new Error('unsupported VSIX ZIP directory');
    let offset = zip.readUInt32LE(end + 16);
    let found = false;
    for (let index = 0; index < zip.readUInt16LE(end + 10); index++) {
        if (zip.readUInt32LE(offset) !== 0x02014b50) throw new Error('invalid VSIX ZIP directory');
        const nameSize = zip.readUInt16LE(offset + 28);
        const name = zip.subarray(offset + 46, offset + 46 + nameSize).toString('utf8');
        if (name === 'extension/vendor/verible/linux-x64/verible-verilog-syntax') {
            zip[offset + 5] = 3; // ZIP creator OS: Unix
            zip.writeUInt32LE(((0o100755 << 16) | (zip.readUInt32LE(offset + 38) & 0xffff)) >>> 0, offset + 38);
            found = true;
        }
        offset += 46 + nameSize + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    }
    if (!found) throw new Error('Linux parser is missing from the VSIX');
    fs.writeFileSync(file, zip);
}

// Optional private leak guard when running inside the private otter-rtl-coding repository.
const leakGuardPath = path.join(root, 'packaging', 'public-leak-guard.mjs');
const leakGuard = fs.existsSync(leakGuardPath) ? await import(new URL('../packaging/public-leak-guard.mjs', import.meta.url)) : null;

fs.mkdirSync(outputRoot, {recursive: true});
for (const platform of targets.length ? targets : VSIX_PLATFORMS) {
    const stage = path.join(outputRoot, 'vsix', platform);
    cleanup.removeOwnedDirectory(stage, outputRoot);
    fs.mkdirSync(stage, {recursive: true});

    for (const entry of PUBLIC_VSIX_ENTRIES) copyEntry(entry, stage);
    copyEntry(`vendor/verible/${platform}`, stage);

    if (platform === 'linux-x64') {
        fs.chmodSync(path.join(stage, 'vendor/verible/linux-x64/verible-verilog-syntax'), 0o755);
    }

    for (const name of PUBLIC_EDITOR_STRIP_FROM_SUBDIR) {
        const subFile = path.join(stage, 'editors/vscode', name);
        if (fs.existsSync(subFile)) fs.unlinkSync(subFile);
    }
    for (const [srcRel, dstRel] of PUBLIC_EDITOR_ROOT_FILES) {
        fs.copyFileSync(path.join(root, srcRel), path.join(stage, dstRel));
    }

    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'editors/vscode/package.json'), 'utf8'));
    const releaseVersion = manifest.version;
    if (!/^\d+\.\d+\.\d+$/.test(String(releaseVersion))) {
        throw new Error(`published extension version must be x.y.z: ${releaseVersion}`);
    }
    manifest.version = releaseMode ? releaseVersion : testPackageVersion(releaseVersion);
    delete manifest.dependencies;
    delete manifest.devDependencies;

    const asset = value => `editors/vscode/${value.replace(/^\.\//, '')}`;
    manifest.main = './editors/vscode/extension.js';
    manifest.icon = asset(manifest.icon);
    for (const language of manifest.contributes.languages) {
        if (language.configuration) language.configuration = asset(language.configuration);
    }
    for (const grammar of manifest.contributes.grammars) grammar.path = asset(grammar.path);
    for (const views of Object.values(manifest.contributes.viewsContainers)) {
        for (const view of views) view.icon = asset(view.icon);
    }
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n');
    fs.copyFileSync(path.join(root, 'editors/vscode/.vscodeignore'), path.join(stage, '.vscodeignore'));

    if (leakGuard) {
        leakGuard.assertNoPublicLeaks(stage, `VSIX stage (${platform})`);
    }

    const suffix = releaseMode ? `-${platform}.vsix` : `-${platform}-test.vsix`;
    const output = path.join(outputRoot, `${manifest.name}-${manifest.version}${suffix}`);
    const result = spawnSync(process.execPath, [vsce, 'package', '--no-dependencies', '--no-yarn',
        '--target', platform, '--out', output], {cwd: stage, stdio: 'inherit'});
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error(`VSIX 打包失败 (${platform}): ${result.status}`);
    if (platform === 'linux-x64') retainLinuxParserMode(output);

    const mode = releaseMode ? 'release' : 'dev';
    fs.writeFileSync(path.join(outputRoot, `vsix-version-${platform}.json`), JSON.stringify({
        release: releaseVersion,
        version: manifest.version,
        mode,
        artifact: path.basename(output)
    }) + '\n');

    for (const file of fs.readdirSync(outputRoot)) {
        if (file.startsWith(`${manifest.name}-`) && file.endsWith(suffix) && file !== path.basename(output)) {
            fs.unlinkSync(path.join(outputRoot, file));
        }
    }
}
