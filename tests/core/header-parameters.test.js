'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const path = require('node:path');
const core = require('../../src/core/formatter');
const {formatAsync} = require('../../src/core/formatter/async');
const {parse, tokenSignature} = require('../../src/core/formatter/cst-layout');

const sample = [
    'module parameters #(',
    '    parameter integer P_PPC=1,',
    '    parameter integer P_VI_DW=8,',
    '    parameter integer P_TAG_DW=1,',
    '    parameter P_CHROMA_FILE = (P_VI_DW == 12) ? "modules/isp/isp_colorfulness/data/chroma_u12.hex" :',
    '              ((P_VI_DW == 10) ? "modules/isp/isp_colorfulness/data/chroma_u10.hex" :',
    '                 "modules/isp/isp_colorfulness/data/chroma_u8.hex"), //comment',
    '    parameter P_LUMA_FILE = (P_VI_DW == 12) ? "modules/isp/isp_colorfulness/data/luma_u12.hex" :',
    '              ((P_VI_DW == 10) ? "modules/isp/isp_colorfulness/data/luma_u10.hex" :',
    '                 "modules/isp/isp_colorfulness/data/luma_u8.hex"), //luma',
    '    localparam integer P_COUNT=P_PPC * P_VI_DW',
    ') (',
    '    input wire i_clk',
    ');',
    'endmodule'
];

function checkTokens(before, after) {
    assert.deepEqual(tokenSignature(parse(Buffer.from(after.join('\n')))),
        tokenSignature(parse(Buffer.from(before.join('\n')))));
}

test('普通参数保留既有单空格前缀与固定排版，混合类型和长名称不拆出修饰符列', () => {
    const source = ['module prefix_style #(',
        '    parameter integer   P_SAMPLE_DW =   8       ,// 样本位宽',
        '    parameter integer   P_MAX_WIDTH =   2048     // 最大行宽',
        ')();', 'endmodule'];
    assert.deepEqual(core.formatLineRange(source, 4).lines, source);
    const mixed = ['module mixed_types #(',
        '    parameter   integer P_A = 1,',
        '    localparam  integer P_B = 2,',
        '    parameter logic signed [7:0] P_C = 3,',
        '    parameter bit P_D = 0,',
        '    parameter P_' + 'LONG'.repeat(20) + ' = 1,',
        '    parameter integer P_' + 'TYPED'.repeat(16) + ' = 1,',
        '    parameter P_E = 9', ')();', 'endmodule'];
    for (const tab of [2, 4, 8]) {
        const result = core.formatLineRange(mixed, tab);
        assert.match(result.lines[1], /^    parameter integer /);
        assert.match(result.lines[2], /^    localparam integer /);
        assert.match(result.lines[3], /^    parameter logic signed /);
        assert.match(result.lines[4], /^    parameter bit /);
        assert.match(result.lines[6], /^    parameter integer /);
        assert.equal(new Set([1, 2, 3, 4, 7].map(i => result.lines[i].indexOf('P_'))).size, 1);
        assert.deepEqual(core.formatLineRange(result.lines, tab).changes, []);
        checkTokens(mixed, result.lines);
    }
});

test('已识别多行三目参数按条件与分支结构对齐，并决定同组尾列', () => {
    const result = core.formatLineRange(sample, 4);
    const headers = [1, 2, 3, 4, 7, 10];
    assert.equal(new Set(headers.map(i => result.lines[i].indexOf('='))).size, 1);
    assert.equal(new Set(headers.map(i => result.lines[i].indexOf(/P_/.exec(result.lines[i])[0]))).size, 1);
    assert.match(result.lines[1], /^    parameter integer /);
    assert.match(result.lines[10], /^    localparam integer /);
    for (const i of [1, 2, 3, 6, 9]) assert.equal(result.lines[i].lastIndexOf(','), 117);
    const valueColumn = result.lines[4].indexOf('"');
    for (const i of [5, 6, 8, 9]) {
        assert.equal(result.lines[i].indexOf('"'), valueColumn);
        assert.equal(result.lines[i].match(/"[^"]+"/)[0], sample[i].match(/"[^"]+"/)[0]);
    }
    const shorter = sample.map(line => line.replace(/modules\/isp\/isp_colorfulness\/data\//g, 'data/'));
    const compact = core.formatLineRange(shorter, 4);
    for (const i of [1, 2, 3, 10]) {
        assert.equal(result.lines[i].indexOf('='), compact.lines[i].indexOf('='));
    }
    assert.ok(compact.lines[1].indexOf(',') < result.lines[1].indexOf(','));
    assert.equal(result.lines.length, sample.length);
    assert.deepEqual(core.formatLineRange(result.lines, 4).changes, []);
    checkTokens(sample, result.lines);
});

test('单行type参数恢复既有版式，多行类型仍保留并报告', () => {
    const source = ['module type_style #(', '    parameter type P_A=int, // type',
        '    parameter integer P_B=2 // count', ')();', 'endmodule'];
    const expected = ['module type_style #(', '    parameter type      P_A =   int ,// type',
        '    parameter integer   P_B =   2    // count', ')();', 'endmodule'];
    const result = core.formatLineRange(source, 4);
    assert.deepEqual(result.lines, expected);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(core.formatLineRange(result.lines, 4).changes, []);
    checkTokens(source, result.lines);
    for (const type of ['logic signed [7:0]', 'pkg::word_t']) {
        const typed = source.map(line => line.replace('=int,', `=${type},`));
        const formatted = core.formatLineRange(typed, 4);
        assert.deepEqual(formatted.skipped, []);
        assert.ok(formatted.lines[1].includes(type));
        checkTokens(typed, formatted.lines);
    }
    const multiline = ['module type_lines #(', '    parameter type P_T = logic', '      [7:0]', ')();', 'endmodule'];
    const preserved = core.formatLineRange(multiline, 4);
    assert.deepEqual(preserved.lines, multiline);
    assert.ok(preserved.skipped.some(item => item.reason === '跨行类型参数，保留原文'));
});

test('多行参数选区覆盖单独续行和声明头，worker 与 Core 一致且范围外原文不变', async () => {
    const full = core.formatLineRange(sample, 4);
    assert.deepEqual(await formatAsync(sample, 4), full);
    for (const [first, last] of [[1, 1], [4, 4], [5, 5], [6, 6], [4, 6]]) {
        const result = core.formatLineRange(sample, 4, first, last);
        assert.deepEqual(await formatAsync(sample, 4, first, last), result);
        for (let i = 0; i < sample.length; i++) {
            assert.equal(result.lines[i], i >= first && i <= last ? full.lines[i] : sample[i]);
        }
        assert.ok(result.changes.every(edit => edit.line >= first && edit.line <= last));
        assert.deepEqual(core.formatLineRange(result.lines, 4, first, last).changes, []);
        checkTokens(sample, result.lines);
    }
});

test('模块头初值以代码总行宽限制尾列，字符串内容和无逗号末参数保留', () => {
    const value = '"' + 'x'.repeat(90) + '"';
    const source = [
        'module widths #(',
        '    parameter integer P_SHORT = 1,',
        `    parameter P_TEXT = ${value},`,
        '    parameter P_LAST = (P_SHORT == 1) ? "keep  // , ) : spaces" :',
        '                 "last  \\"quote\\" // string" //末参数',
        ')();',
        'endmodule'
    ];
    for (const tab of [2, 4, 8, 16]) {
        const result = core.formatLineRange(source, tab);
        const shortOnly = core.formatLineRange(source.map(line => line.replace(value, '1')), tab);
        assert.equal(result.lines[1], shortOnly.lines[1]);
        if (tab === 4) assert.ok(result.lines[1].indexOf(',') < 60, result.lines[1]);
        assert.ok(result.lines[2].endsWith(value + ' ,'));
        assert.equal(result.lines[4].search(/\S/), result.lines[3].indexOf('(P_SHORT'));
        assert.ok(result.lines[4].endsWith('// 末参数'));
        assert.deepEqual(core.formatLineRange(result.lines, tab).changes, []);
        checkTokens(source, result.lines);
    }
});

test('实参逗号依据 CST 保留，多行块注释、宏和同一行多参数保留并报告', () => {
    const source = [
        'module safe #(',
        '    parameter integer P_WIDTH = 8,',
        '    parameter P_CALL = choose(P_WIDTH,',
        '                  2),',
        '    parameter P_COMMENT = (P_WIDTH + /* keep */',
        '        1),',
        '    parameter P_MACRO = `DEFAULT_VALUE,',
        '    parameter P_A = 1, parameter P_B = 2',
        ')();',
        'endmodule'
    ];
    const result = core.formatLineRange(source, 4);
    assert.ok(result.lines[2].endsWith('choose(P_WIDTH,'));
    assert.equal(result.lines[3].search(/\S/), result.lines[2].indexOf('choose('));
    assert.equal(result.lines[3].indexOf(','), result.lines[1].indexOf(','));
    for (const i of [4, 5, 6, 7]) assert.equal(result.lines[i], source[i]);
    assert.equal(result.skipped.filter(row => row.tag === 'kParamDeclaration').length, 4);
    assert.deepEqual(core.formatLineRange(result.lines, 4).changes, []);
    checkTokens(source, result.lines);
});

test('三行参数表达式起点、末行逗号和注释与本组对齐，旧尾空格不影响结果', async () => {
    const source = fs.readFileSync(path.join(__dirname, '../fixtures/formatter/header-continuation.sv'), 'utf8').trimEnd().split(/\r?\n/);
    for (const tab of [2, 4, 8]) {
        const full = core.formatLineRange(source, tab);
        const valueColumn = full.lines[4].indexOf('P_COMPACT ?');
        assert.equal(full.lines[5].search(/\S/), valueColumn);
        assert.equal(full.lines[6].search(/\S/), valueColumn);
        assert.equal(full.lines[6].indexOf(','), full.lines[1].indexOf(','));
        assert.equal(full.lines[6].indexOf('//'), full.lines[1].indexOf('//'));
        assert.equal(full.lines[8].indexOf('//'), full.lines[1].indexOf('//'));
        assert.deepEqual(core.formatLineRange(full.lines, tab).changes, []);
        const partial = core.formatLineRange(source, tab, 6, 6);
        assert.deepEqual(partial.lines, source.map((line, i) => i === 6 ? full.lines[i] : line));
        checkTokens(source, full.lines);
    }
    assert.deepEqual(await formatAsync(source, 4), core.formatLineRange(source, 4));
});

test('等号后空行、函数实参逗号、独立末尾逗号与长末行均保留语义', () => {
    const source = ['module edge_cases #(', '    parameter P_A = 123456789, // A',
        '    parameter P_B =', '  choose(1, // argument comma', '     2)', '    , // B',
        '    parameter P_TEXT = 1 ? "short" :', '   "' + 'x'.repeat(140) + '" // long',
        ')();', 'endmodule'];
    const result = core.formatLineRange(source, 4);
    const vc = result.lines[1].indexOf('123456789');
    assert.equal(result.lines[3].search(/\S/), vc);
    assert.equal(result.lines[4].search(/\S/), vc + 4);
    assert.equal(result.lines[5].indexOf(','), result.lines[1].indexOf(','));
    assert.equal(result.lines[5].indexOf('//'), result.lines[1].indexOf('//'));
    assert.ok(result.lines[3].endsWith('choose(1, // argument comma'));
    assert.ok(result.lines[7].endsWith('"  // long'));
    assert.ok(result.lines[1].indexOf(',') < 60);
    assert.deepEqual(core.formatLineRange(result.lines, 4).changes, []);
    checkTokens(source, result.lines);
});

test('模块头支持 integer/bit/pkg::type/typedef/interface.modport 端口与属性保留且不粘连标识符', () => {
    const source = [
        'module sv_ports #(',
        '    parameter int P_WIDTH = 8',
        ')(',
        '    input  logic        i_clk,',
        '    output reg          o_done,',
        '    output integer      o_fail_count,',
        '    input  integer      i_shift,',
        '    input  bit [7:0]    i_mask,',
        '    input  pkg::my_t    i_pkg_data,',
        '    input  typedef_t    i_td_data,',
        '    my_if.master        bus,',
        '    (* mark_debug = "true" *) input logic i_dbg',
        ');',
        'endmodule'
    ];
    const result = core.formatLineRange(source, 4);
    assert.doesNotMatch(result.lines.join('\n'), /integero_fail_count|integeri_shift|pkg::my_ti_|typedef_ti_|masterbus/);
    assert.ok(result.lines[5].includes('output integer'));
    assert.ok(result.lines[5].includes('o_fail_count'));
    assert.ok(result.lines[6].includes('input integer'));
    assert.ok(result.lines[6].includes('i_shift'));
    assert.ok(result.lines[7].includes('input bit'));
    assert.ok(result.lines[7].includes('[7:0]'));
    assert.ok(result.lines[7].includes('i_mask'));
    assert.ok(result.lines[8].includes('input pkg::my_t'));
    assert.ok(result.lines[8].includes('i_pkg_data'));
    assert.ok(result.lines[9].includes('input typedef_t'));
    assert.ok(result.lines[9].includes('i_td_data'));
    assert.ok(result.lines[10].includes('my_if.master'));
    assert.ok(result.lines[10].includes('bus'));
    assert.equal(result.lines[11], source[11]);
    assert.equal(new Set([3, 4, 5, 6, 7, 8, 9, 10].map(i => {
        const {parseDeclBody} = require('../../src/core/formatter/interface-renderer');
        const parsed = parseDeclBody(result.lines[i]);
        return result.lines[i].indexOf(parsed.name);
    })).size, 1);
    assert.deepEqual(core.formatLineRange(result.lines, 4).changes, []);
    checkTokens(source, result.lines);
});
