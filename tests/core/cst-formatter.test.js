'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {parse, layout, getRows, tokenSignature} = require('../../src/core/formatter/cst-layout');
const {formatAsync} = require('../../src/core/formatter/async');
const {formatFile, main} = require('../../src/cli/format-cli');
const fixture = path.join(__dirname, '../fixtures/formatter/declarations.sv');
const expected = fs.readFileSync(path.join(__dirname, '../fixtures/formatter/declarations.expected.sv'), 'utf8');
const formatter = require('../../src/core/formatter');
const {removeOwnedDirectory} = require('../../scripts/owned-output.cjs');
const fmt = text => {
    const lines = text.split(/\r?\n/);
    return formatter.formatLineRange(lines, 4, 0, lines.length - 1);
};

test('CST 固定样本：跨声明类型、范围冒号、genvar、数组、中文和作用域', () => {
    const input = parse(fixture), result = layout(input);
    assert.equal(result.output.toString().replace(/\r\n/g, '\n'), expected.replace(/\r\n/g, '\n'));
    const checked = parse(result.output);
    assert.deepEqual(tokenSignature(checked), tokenSignature(input));
    assert.ok(layout(checked).output.equals(result.output));
    const lines = result.output.toString().split(/\r?\n/);
    const row = name => lines.find(l => l.includes(name));
    for (const name of ['P_ST_IDLE', 'r_st_current', 'w_data', 'g_outer', 'g_x']) {
        assert.equal(row(name).indexOf(name), row('P_DW ').indexOf('P_DW'));
    }
    assert.equal(row('w_data').indexOf('['), row('r_st_current').indexOf('['));
    assert.equal(row('w_data').indexOf(':0]'), row('r_st_current').indexOf(':0]'));
    assert.equal(row('g_inner').indexOf('g_inner'), row('r_local').indexOf('r_local'));
    assert.ok(row('r_small').length < 40);
    assert.ok(row('r_local').length < 70);
    for (const line of input.source.toString().split(/\r?\n/).filter(l => /for \(genvar|^\/\//.test(l))) {
        assert.ok(lines.includes(line));
    }
    assert.deepEqual(result.output.toString().match(/\r\n|\n/g), input.source.toString().match(/\r\n|\n/g));
});

test('带位宽的 wire 从数据类型节点取维度，与 reg 对齐并保留 unpacked 数组', () => {
    const text = "module m;\nreg signed [15:0] r_data;\nwire signed [7:0] w_data [0:2];\nwire w_valid;\nendmodule";
    const rows = getRows(parse(Buffer.from(text))).rows;
    assert.deepEqual(rows.map(r => [r.qualifiers, r.packed, r.unpacked]), [
        ['signed', '[15:0]', ''], ['signed', '[7:0]', '[0:2]'], ['', '', '']
    ]);
    const result = fmt(text);
    assert.equal(result.lines[1].indexOf('['), result.lines[2].indexOf('['));
    assert.deepEqual(fmt(result.lines.join('\n')).lines, result.lines);
});

test('超长初值只延伸本行，字符串和多维数组 token 保持不变', () => {
    const value = 'P_WIDTH + '.repeat(30) + '1';
    const short = 'module m;\nlocalparam integer P_A = 1;\nlocalparam integer P_B = 2;\n';
    const text = short + `localparam integer P_L = ${value};\n` +
        'localparam string P_TEXT = "keep  two // spaces";\n' +
        "reg [3:0][7:0] r_array [0:2] = '{default:'0};\nendmodule";
    const result = fmt(text);
    assert.equal(result.lines[1].indexOf(';'), result.lines[2].indexOf(';'));
    assert.equal(result.lines[1].indexOf('='), result.lines[3].indexOf('='));
    assert.ok(result.lines[1].length < 100);
    assert.ok(result.lines[3].includes(value + ' ;'));
    assert.ok(result.lines[4].includes('"keep  two // spaces"'));
    assert.deepEqual(tokenSignature(parse(Buffer.from(result.lines.join('\n')))), tokenSignature(parse(Buffer.from(text))));
});

test('多变量、跨行和块注释声明保留并报告，过程块不参与列宽', () => {
    const text = 'module m;\nwire w_a, w_b;\nlocalparam integer P_A =\n  1;\n' +
        'reg /* comment */ r_a;\nreg r_short;\n' +
        'always @* begin : p\n    reg [1023:0] r_very_long_local_signal;\nend\nendmodule';
    const lines = text.split('\n'), result = fmt(text);
    assert.equal(result.skipped.length, 3);
    for (const i of [1, 2, 3, 4, 6, 7, 8]) assert.equal(result.lines[i], lines[i]);
    assert.ok(result.lines[5].length < 30);
});

test('CLI、worker 共用引擎；范围只写选中行，保留 BOM 和混合换行', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-cst-'));
    t.after(() => removeOwnedDirectory(dir, os.tmpdir(), {prefix: 'otter-cst-'}));
    const file = path.join(dir, 'sample.sv');
    const text = fs.readFileSync(fixture, 'utf8').replace(/\r\n/g, '\n');
    const lines = text.split('\n');
    const full = fmt(text);
    assert.deepEqual((await formatAsync(lines, 4, 0, lines.length - 1)).lines, full.lines);
    const index = lines.findIndex(l => l.includes('genvar g_outer'));
    const selection = await formatAsync(lines, 4, index, index);
    assert.equal(selection.lines[index], full.lines[index]);
    assert.ok(selection.changes.every(e => e.line === index));
    const original = '\uFEFF' + lines.map((l, i) => l + (i < lines.length - 1 ? (i % 2 ? '\n' : '\r\n') : '')).join('');
    fs.writeFileSync(file, original);
    const options = {mode: 'check', tabSize: 4, startLine: null, endLine: null};
    assert.equal(formatFile(file, options).changed, true);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    const result = formatFile(file, {...options, mode: 'write'});
    assert.ok(result.skipped.length > 0);
    const actual = fs.readFileSync(file, 'utf8');
    assert.equal(actual.slice(1).split(/\r?\n/).join('\n'), full.lines.join('\n'));
    assert.equal(actual[0], '\uFEFF');
    assert.deepEqual(actual.match(/\r\n|\n/g), original.match(/\r\n|\n/g));
    assert.equal(formatFile(file, options).changed, false);
});

test('非法输入 CLI 返回 error 且不写入，worker 拒绝修改', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-cst-invalid-'));
    t.after(() => removeOwnedDirectory(dir, os.tmpdir(), {prefix: 'otter-cst-invalid-'}));
    const file = path.join(dir, 'broken.sv'), original = 'module broken(input ;\n';
    fs.writeFileSync(file, original);
    let checkOut = '';
    const checkCode = main(['--check', '--json', file], {stdout: {write(s) {checkOut += s;}}, stderr: {write() {}}});
    assert.equal(checkCode, 2);
    assert.match(JSON.parse(checkOut).error, /Verible 解析失败（只读检查）/);
    assert.doesNotMatch(JSON.parse(checkOut).error, /写入/);
    let output = '';
    const code = main(['--write', '--json', file], {stdout: {write(s) {output += s;}}, stderr: {write() {}}});
    assert.equal(code, 2);
    assert.equal(JSON.parse(output).status, 'error');
    assert.match(JSON.parse(output).error, /输入未写入/);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
    await assert.rejects(formatAsync(original.split('\n'), 4, 0, 0), /解析失败/);
});

test('多参数逗号声明安全跳过不删尾项，保留 token', () => {
    const text = [
        'module m;',
        'localparam integer P_D=16,P_C=18,P_S=16384,P_V=P_D+P_C+3-$clog2(P_S),P_LAT=7;',
        'parameter A = 1, B = 2;',
        'parameter type T1 = int, T2 = logic;',
        'localparam integer P_SINGLE = 1;',
        'endmodule'
    ].join('\n');
    const result = fmt(text);
    assert.equal(result.lines[1], 'localparam integer P_D=16,P_C=18,P_S=16384,P_V=P_D+P_C+3-$clog2(P_S),P_LAT=7;');
    assert.equal(result.lines[2], 'parameter A = 1, B = 2;');
    assert.equal(result.lines[3], 'parameter type T1 = int, T2 = logic;');
    assert.equal(result.skipped.filter(s => s.reason === '多参数声明，保留原文').length, 3);
    assert.deepEqual(tokenSignature(parse(Buffer.from(result.lines.join('\n')))), tokenSignature(parse(Buffer.from(text))));
});

test('无类型 localparam 与单变量 wire 赋值正常格式化，模块例化不误报 skipped', () => {
    const text = [
        'module m;',
        '    localparam P_A = 1;',
        '    localparam signed P_B = -1;',
        '    localparam integer P_C = 2;',
        '    wire [9:0] w_row=i_index[10:1]+10\'((1)==0);',
        '    wire signed [7:0] w_s = 8\'sd0;',
        '    wire w_plain;',
        '    wire w_m1, w_m2;',
        '    wire w_a1 = 1, w_a2 = 2;',
        '    longint r_unhandled;',
        '    (* dont_touch = "true" *) sub_mod #(.P(1)) u0 (.i_clk(w_plain));',
        '    my_if.master u_if();',
        'endmodule'
    ].join('\n');
    const result = fmt(text);
    assert.match(result.lines[1], /^\s*localparam\s+P_A\s+=\s+1\s+;$/);
    assert.match(result.lines[2], /^\s*localparam\s+signed\s+P_B\s+=\s+-1\s+;$/);
    assert.match(result.lines[4], /^\s*wire\s+\[9\s*:0\]\s+w_row\s+=\s+i_index\[10:1\]\+10'\(\(1\)==0\)\s+;$/);
    assert.match(result.lines[5], /^\s*wire\s+signed\s+\[7\s*:0\]\s+w_s\s+=\s+8'sd0\s+;$/);
    assert.equal(result.lines[1].indexOf('P_A'), result.lines[3].indexOf('P_C'));
    assert.equal(result.lines[4].indexOf('w_row'), result.lines[6].indexOf('w_plain'));
    assert.deepEqual(result.skipped.map(s => s.reason), [
        '多网络声明，保留原文',
        '多网络声明，保留原文',
        '未覆盖的类型/属性声明'
    ]);
    assert.deepEqual(fmt(result.lines.join('\n')).changes, []);
    assert.deepEqual(tokenSignature(parse(Buffer.from(result.lines.join('\n')))), tokenSignature(parse(Buffer.from(text))));
});

test('顶层 .svh 与 package 内 localparam 块独立对齐且保持函数内部原样', () => {
    const svh = [
        '// top constants block 1',
        'localparam integer P_A = 1;',
        'localparam P_B = 2;',
        '',
        'function automatic integer fn(input integer shift);',
        '    localparam integer P_INNER_SHOULD_STAY_UNTOUCHED = 99;',
        '    fn = shift + P_INNER_SHOULD_STAY_UNTOUCHED;',
        'endfunction',
        '',
        'localparam integer P_MUCH_LONGER_BLOCK2_NAME = 10;',
        'localparam P_SHORT = 3;'
    ].join('\n');
    const svhRes = fmt(svh);
    assert.equal(svhRes.skipped.length, 0);
    assert.equal(svhRes.lines[1].indexOf('='), svhRes.lines[2].indexOf('='));
    assert.equal(svhRes.lines[9].indexOf('='), svhRes.lines[10].indexOf('='));
    assert.ok(svhRes.lines[1].indexOf('=') < svhRes.lines[9].indexOf('='), 'separate top-level blocks align independently');
    assert.equal(svhRes.lines[5], '    localparam integer P_INNER_SHOULD_STAY_UNTOUCHED = 99;');
    assert.deepEqual(fmt(svhRes.lines.join('\n')).changes, []);
    assert.deepEqual(tokenSignature(parse(Buffer.from(svhRes.lines.join('\n')))), tokenSignature(parse(Buffer.from(svh))));

    const pkg = [
        'package demo_pkg;',
        'localparam integer P_X = 1;',
        'localparam P_LONGER_Y = 2;',
        'function automatic int f(input int a); return a; endfunction',
        'endpackage'
    ].join('\n');
    const pkgRes = fmt(pkg);
    assert.equal(pkgRes.skipped.length, 0);
    assert.equal(pkgRes.lines[1].indexOf('='), pkgRes.lines[2].indexOf('='));
    assert.deepEqual(fmt(pkgRes.lines.join('\n')).changes, []);
    assert.deepEqual(tokenSignature(parse(Buffer.from(pkgRes.lines.join('\n')))), tokenSignature(parse(Buffer.from(pkg))));
});

test('首行首字节即 localparam/parameter 的无注释 .svh 不会因 lastIndexOf(-1) 错位', () => {
    const svh = 'localparam int A = 1;\nlocalparam B = 2;\n';
    const res = formatter.formatText(svh);
    assert.equal(res.skipped.length, 0);
    assert.equal(res.lines[0].indexOf('='), res.lines[1].indexOf('='));
    assert.equal(formatter.formatText(res.content).changes.length, 0);
    assert.deepEqual(tokenSignature(parse(Buffer.from(res.content))), tokenSignature(parse(Buffer.from(svh))));
});
