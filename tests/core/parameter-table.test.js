'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const core = require('../../src/core/formatter');
const {formatAsync} = require('../../src/core/formatter/async');
const {parse, tokenSignature} = require('../../src/core/formatter/cst-layout');

const directory = path.join(__dirname, '../fixtures/formatter');
const source = core.splitText(fs.readFileSync(path.join(directory, 'parameter-table.sv'), 'utf8')).lines;
const expected = core.splitText(fs.readFileSync(path.join(directory, 'parameter-table.expected.sv'), 'utf8')).lines;

function checkTokens(before, after) {
    assert.deepEqual(tokenSignature(parse(Buffer.from(after.join('\n')))),
        tokenSignature(parse(Buffer.from(before.join('\n')))));
}

test('模块头三目参数按手调固定基准对齐条件、真假分支与整组尾列', () => {
    const result = core.formatLineRange(source, 4);
    assert.deepEqual(result.lines, expected);
    assert.deepEqual(result.skipped, []);
    for (const line of [4, 5, 7, 8]) {
        assert.equal(result.lines[line].indexOf('?'), 60);
        assert.equal(result.lines[line].indexOf('"'), 64);
        assert.equal(result.lines[line].lastIndexOf(':'), 115);
    }
    for (const line of [6, 9]) {
        assert.equal(result.lines[line].indexOf('"'), 64);
        assert.equal(result.lines[line].lastIndexOf(')'), 115);
    }
    for (const line of [1, 2, 3, 6, 9, 10]) {
        assert.equal(result.lines[line].indexOf(','), 117);
        assert.equal(result.lines[line].indexOf('//'), 118);
    }
    assert.equal(result.lines[11].indexOf('//'), 118);
    assert.deepEqual(core.formatLineRange(result.lines, 4).changes, []);
    checkTokens(source, result.lines);
});

test('手调三目布局由CST和字段长度决定，旧空白与字符串内伪分隔符不干扰', () => {
    const disturbed = source.map(line => line.includes('P_VI_DW ==') || /^\s*"/.test(line)
        ? line.replace(/^\s+/, '  ').replace(/\? +"/g, '? "').replace(/" +([:)])/g, '" $1') : line);
    assert.deepEqual(core.formatLineRange(disturbed, 4).lines, expected);
    const strings = source.map(line => line.replace(/chroma_u(12|10|8)\.hex/g, 'chroma_u$1 // , : ?.hex'));
    const result = core.formatLineRange(strings, 4);
    assert.deepEqual(core.formatLineRange(result.lines, 4).changes, []);
    checkTokens(strings, result.lines);
});

test('手调三目布局的worker、声明头和单独续行选区使用同组布局且不越界', async () => {
    const full = core.formatLineRange(source, 4);
    assert.deepEqual(await formatAsync(source, 4), full);
    for (const [first, last] of [[1, 1], [4, 4], [5, 5], [6, 6], [10, 11], [4, 6]]) {
        const partial = core.formatLineRange(source, 4, first, last);
        assert.deepEqual(partial.lines, source.map((line, i) => i >= first && i <= last ? expected[i] : line));
        assert.deepEqual(core.formatLineRange(partial.lines, 4, first, last).changes, []);
        checkTokens(source, partial.lines);
    }
});

test('简单false-chain使用字段宽度和tab布局，多个末尾括号保留且与整组尾列一致', () => {
    const input = ['module literal_chain #(', '    parameter P_A = 1, // A',
        '    parameter P_SELECT = P_A ? "one" :',
        '      (P_A == 2 ? "two" :',
        '           (P_A == 3 ? P_A :',
        '             0)), // choice',
        '    localparam integer P_B = 2 // B', ')();', 'endmodule'];
    for (const tab of [2, 4, 8]) {
        const result = core.formatLineRange(input, tab);
        const question = result.lines[2].indexOf('?');
        const value = result.lines[2].indexOf('"');
        for (const i of [3, 4]) assert.equal(result.lines[i].indexOf('?'), question);
        assert.equal(result.lines[3].indexOf('"'), value);
        assert.equal(result.lines[5].search(/\S/), value);
        assert.equal(result.lines[5].indexOf(')'), result.lines[2].lastIndexOf(':'));
        assert.equal(result.lines[5].indexOf(','), result.lines[1].indexOf(','));
        assert.equal(result.lines[5].indexOf('//'), result.lines[6].indexOf('//'));
        assert.deepEqual(core.formatLineRange(result.lines, tab).changes, []);
        checkTokens(input, result.lines);
    }
});

test('复杂调用和true分支嵌套三目沿用普通续行，保持tokens和局部范围', () => {
    for (const expression of [
        ['P_A ? choose(1, 2) :', '(P_A ? 2 :', '3)'],
        ['P_A ? 1 :', '(P_A ? 2 :', 'choose(1, 2))'],
        ['P_A ? (P_A ? 1 : 2) :', '(P_A ? 2 :', '3)']
    ]) {
        const input = ['module complex_chain #(', '    parameter P_A = 1,',
            '    parameter P_SELECT = ' + expression[0], '  ' + expression[1],
            '        ' + expression[2], ')();', 'endmodule'];
        const result = core.formatLineRange(input, 4);
        assert.ok(result.lines[1].indexOf(',') < 60);
        assert.ok(result.lines[2].endsWith(expression[0]));
        assert.deepEqual(core.formatLineRange(result.lines, 4).changes, []);
        const partial = core.formatLineRange(input, 4, 3, 3);
        assert.deepEqual(partial.lines, input.map((line, i) => i === 3 ? result.lines[i] : line));
        checkTokens(input, result.lines);
    }
});
