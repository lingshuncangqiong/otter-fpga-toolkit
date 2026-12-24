'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {spawnSync} = require('node:child_process');
const core = require('../../src/core/formatter');
const {formatAsync} = require('../../src/core/formatter/async');
const {parse, tokenSignature} = require('../../src/core/formatter/cst-layout');
const {removeOwnedDirectory} = require('../../scripts/owned-output.cjs');

const root = path.resolve(__dirname, '../..');
const fixture = fs.readFileSync(path.join(root, 'tests/fixtures/formatter/declarations.sv'), 'utf8');
const expected = fs.readFileSync(path.join(root, 'tests/fixtures/formatter/declarations.expected.sv'), 'utf8');

function temporary(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-core-contract-'));
    t.after(() => removeOwnedDirectory(dir, os.tmpdir(), {prefix: 'otter-core-contract-'}));
    return dir;
}

test('正式 Core 与 worker 保留固定预期及完整 changes/skipped，选区仍用完整作用域', async () => {
    const lines = core.splitText(fixture).lines;
    const full = core.formatLineRange(lines, 4);
    assert.equal(full.lines.join('\n'), expected.replace(/\r\n/g, '\n'));
    assert.ok(full.changes.length > 0);
    assert.ok(full.skipped.length > 0);
    assert.deepEqual(await formatAsync(lines, 4), full);
    const selected = lines.findIndex(line => line.includes('genvar g_outer'));
    const partial = core.formatLineRange(lines, 4, selected, selected);
    assert.deepEqual(await formatAsync(lines, 4, selected, selected), partial);
    assert.deepEqual(partial.changes, [{line: selected, text: full.lines[selected]}]);
    assert.deepEqual(partial.skipped, full.skipped);
    for (let index = 0; index < lines.length; index++) {
        if (index !== selected) assert.equal(partial.lines[index], lines[index]);
    }
    assert.deepEqual(tokenSignature(parse(Buffer.from(full.lines.join('\n')))), tokenSignature(parse(Buffer.from(fixture))));
});

test('text/file Core 保留 BOM、逐行 LF/CRLF/CR、混合换行、末尾策略及范围外原文', t => {
    const dir = temporary(t);
    const lines = ['module m;', 'wire a;// 中文', 'wire [31:0] longer_name;', 'endmodule'];
    const full = core.formatLineRange(lines, 4);
    for (const bom of ['', '\uFEFF']) {
        for (const endings of [['\n', '\n', '\n'], ['\r\n', '\r\n', '\r\n'],
            ['\r', '\r', '\r'], ['\r\n', '\n', '\r']]) {
            for (const trailing of ['', '\r\n']) {
                const text = bom + core.joinText(lines, endings) + trailing;
                const result = core.formatText(text, {first: 1, last: 1});
                assert.deepEqual(result.changes, [{line: 1, text: full.lines[1]}]);
                assert.equal(result.content, bom + core.joinText([lines[0], full.lines[1], ...lines.slice(2)], endings) + trailing);
                const file = path.join(dir, 'endings.sv');
                fs.writeFileSync(file, text);
                const check = core.formatFile(file, {mode: 'check', startLine: 2, endLine: 2});
                assert.deepEqual(check.changedLines, [2]);
                assert.equal(fs.readFileSync(file, 'utf8'), text);
                core.formatFile(file, {mode: 'write', startLine: 2, endLine: 2});
                assert.equal(fs.readFileSync(file, 'utf8'), result.content);
                assert.equal(core.formatFile(file, {startLine: 2, endLine: 2}).changed, false);
            }
        }
    }
});

test('Core、CLI 和 worker 在外部 cwd 独立加载，禁止编辑器加载与 Module._load 改写', t => {
    const dir = temporary(t);
    const script = `
        const assert = require('node:assert/strict');
        const Module = require('node:module');
        const load = Module._load;
        const core = require(${JSON.stringify(path.join(root, 'src/core/formatter'))});
        const cli = require(${JSON.stringify(path.join(root, 'src/cli/format-cli'))});
        const {formatAsync} = require(${JSON.stringify(path.join(root, 'src/core/formatter/async'))});
        assert.equal(cli.formatFile, core.formatFile);
        const lines = ${JSON.stringify(core.splitText(fixture).lines)};
        const expected = core.formatLineRange(lines, 4);
        formatAsync(lines, 4).then(result => {
            assert.deepEqual(result, expected);
            assert.equal(Module._load, load);
            assert.ok(!Object.keys(require.cache).some(file => /[\\\\/]editors[\\\\/]/.test(file)));
            process.stdout.write('independent-core-ok');
        }).catch(error => {console.error(error); process.exitCode = 1;});
    `;
    const child = spawnSync(process.execPath, ['--require', path.join(root, 'tests/fixtures/formatter/no-editor.cjs'), '--eval', script],
        {cwd: dir, encoding: 'utf8', timeout: 30000});
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr);
    assert.equal(child.stdout, 'independent-core-ok');
});

const formatCliEntry = () => fs.existsSync(path.join(root, 'src/cli/index.js'))
    ? [path.join(root, 'src/cli/index.js'), 'format']
    : [path.join(root, 'format-cli.js')];

test('明确指定的解析器缺失时 Core/CLI/worker 都失败，不回退且不写入', async t => {
    const dir = temporary(t);
    const file = path.join(dir, 'missing.sv');
    const text = '\uFEFFmodule m;\r\nwire a;\nendmodule\r\n';
    fs.writeFileSync(file, text);
    const parserPath = path.join(dir, 'missing-verible');
    assert.throws(() => core.formatText(text, {parserPath}), /Verible 解析失败/);
    await assert.rejects(formatAsync(core.splitText(text.slice(1)).lines, 4, 0, 3, {parserPath}), /Verible 解析失败/);
    const child = spawnSync(process.execPath, [...formatCliEntry(), '--write', '--json', file],
        {cwd: dir, env: {...process.env, OTTER_RTL_CODING_VERIBLE: parserPath}, encoding: 'utf8', timeout: 30000});
    assert.ifError(child.error);
    assert.equal(child.status, 2, child.stderr);
    assert.equal(JSON.parse(child.stdout).status, 'error');
    assert.match(JSON.parse(child.stdout).error, /Verible 解析失败/);
    assert.deepEqual(fs.readFileSync(file), Buffer.from(text));
});

test('token 校验负路径：CLI 不写入，worker 拒绝结果（仅校验签名注入，解析器真实）', t => {
    const dir = temporary(t);
    const file = path.join(dir, 'token.sv');
    const text = '\uFEFFmodule m;\r\nwire a;\r\nendmodule\r\n';
    fs.writeFileSync(file, text);
    const preload = path.join(root, 'tests/fixtures/formatter/token-drift.cjs');
    const child = spawnSync(process.execPath, ['--require', preload, ...formatCliEntry(), '--write', '--json', file],
        {cwd: dir, encoding: 'utf8', timeout: 30000});
    assert.ifError(child.error);
    assert.equal(child.status, 2, child.stderr);
    assert.match(JSON.parse(child.stdout).error, /token 不一致/);
    assert.deepEqual(fs.readFileSync(file), Buffer.from(text));
    const script = `
        const assert = require('node:assert/strict');
        const {formatAsync} = require(${JSON.stringify(path.join(root, 'src/core/formatter/async'))});
        assert.rejects(formatAsync(['module m;', 'wire a;', 'endmodule'], 4), /token 不一致/)
            .then(() => process.stdout.write('token-rejected'))
            .catch(error => {console.error(error); process.exitCode = 1;});
    `;
    const worker = spawnSync(process.execPath, ['--require', preload, '--eval', script], {cwd: dir, encoding: 'utf8', timeout: 30000});
    assert.ifError(worker.error);
    assert.equal(worker.status, 0, worker.stderr);
    assert.equal(worker.stdout, 'token-rejected');
});

test('parseDeclBody 与 declNames 向后兼容契约：支持 SV 类型、属性前缀与多声明提取', () => {
    const {parseDeclBody, declNames, doFmt} = require('../../src/core/formatter/interface-renderer');
    const cases = [
        ['output integer o_fail_count', {base: 'output', type: 'output integer', width: '', name: 'o_fail_count'}],
        ['input integer shift', {base: 'input', type: 'input integer', width: '', name: 'shift'}],
        ['input bit [7:0] mask', {base: 'input', type: 'input bit', width: '[7:0]', name: 'mask'}],
        ['input pkg::my_t data', {base: 'input', type: 'input pkg::my_t', width: '', name: 'data'}],
        ['input typedef_t data', {base: 'input', type: 'input typedef_t', width: '', name: 'data'}],
        ['my_if.master bus', {base: 'my_if.master', type: 'my_if.master', width: '', name: 'bus'}],
        ['input logic signed [15:0] s_in', {base: 'input', type: 'input logic signed', width: '[15:0]', name: 's_in'}],
        ['input int unsigned cnt', {base: 'input', type: 'input int unsigned', width: '', name: 'cnt'}],
        ['input byte b, output shortint s', {base: 'input', type: 'input byte', width: '', name: 'b'}],
        ['output longint l_val', {base: 'output', type: 'output longint', width: '', name: 'l_val'}],
        ['(* mark_debug = "true" *) input logic [7:0] dbg', {base: 'input', type: 'input logic', width: '[7:0]', name: 'dbg'}],
        ['(* use_dsp = "yes" *) wire signed [7:0] w_p;', {base: 'wire', type: 'wire signed', width: '[7:0]', name: 'w_p'}],
        ['const ref logic [7:0] r_data,', {base: 'ref', type: 'const ref logic', width: '[7:0]', name: 'r_data', rest: ','}],
        ['const ref pkg::my_t r_cfg', {base: 'ref', type: 'const ref pkg::my_t', width: '', name: 'r_cfg', rest: ''}],
        ['const ref typedef_t r_td,', {base: 'ref', type: 'const ref typedef_t', width: '', name: 'r_td', rest: ','}],
        ['const ref r_plain,', {base: 'ref', type: 'const ref', width: '', name: 'r_plain', rest: ','}],
        ['typedef_t sig;', {base: 'typedef_t', type: 'typedef_t', width: '', name: 'sig'}],
        ['input data [0:3],', {base: 'input', type: 'input', width: '', name: 'data'}]
    ];
    for (const [line, expected] of cases) {
        const parsed = parseDeclBody(line);
        assert.ok(parsed, `expected parseDeclBody(${JSON.stringify(line)}) to match`);
        for (const [key, value] of Object.entries(expected)) {
            assert.equal(parsed[key], value, `mismatch ${key} for ${line}`);
        }
    }
    assert.equal(parseDeclBody('input integer'), null);
    assert.equal(parseDeclBody('sub_mod u0 ('), null);
    assert.equal(parseDeclBody('else if (cond)'), null);

    assert.deepEqual(declNames(parseDeclBody('localparam int A = 1, B = 2;')), ['A', 'B']);
    assert.deepEqual(declNames(parseDeclBody('localparam integer P_A = choose(1, 2), P_B = {x, y};')), ['P_A', 'P_B']);
    assert.deepEqual(declNames(parseDeclBody('wire clk_en, clk;')), ['clk_en', 'clk']);
    assert.deepEqual(declNames(parseDeclBody('reg r_a = 1\'b0, r_b = 1\'b1;')), ['r_a', 'r_b']);
    assert.deepEqual(declNames(parseDeclBody('input byte a, output shortint b')), ['a', 'b']);

    // 防粘连保护：即使 rest 含标识符也不得与 name 无空格拼接
    const tightCols = {bc: 8, cp: 0, nc: 8, ec: 12, vc: 16, cc: 8};
    const formatted = doFmt({ind: '    ', type: 'output', name: 'x', unpacked: '', hasEq: false, eq: '', tail: '', continues: false, rest: 'extra', width: '', cl: '', rr: ''}, tightCols, '    output x extra');
    assert.match(formatted, /\bx extra\b/);
});
