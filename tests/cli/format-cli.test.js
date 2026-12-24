'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {capabilities, formatFile, main, parseArgs} = require('../../src/cli/format-cli.js');

test('CLI 参数要求显式选择 check、preview 或 write，preview 必须返回 JSON', () => {
    assert.throws(() => parseArgs(['demo.sv']), /--check, --preview or --write/);
    assert.throws(() => parseArgs(['--check', '--write', 'demo.sv']), /mutually exclusive/);
    assert.throws(() => parseArgs(['--check', '--preview', '--json', 'demo.sv']), /mutually exclusive/);
    assert.throws(() => parseArgs(['--preview', '--write', '--json', 'demo.sv']), /mutually exclusive/);
    assert.throws(() => parseArgs(['--preview', 'demo.sv']), /--preview requires --json/);
    assert.throws(() => parseArgs(['--write', '--start-line', '3', '--end-line', '2', 'demo.sv']), /greater/);
    assert.equal(parseArgs(['--check', '--json', 'demo.sv']).json, true);
    assert.equal(parseArgs(['--preview', '--json', 'demo.sv']).mode, 'preview');
    assert.deepEqual(capabilities().modes, ['check', 'preview', 'write']);
    assert.equal(capabilities().exitCodes.formattingRequired, 1);
});

test('expected-revision 只用于 write，并校验 Core revision 的实际格式', () => {
    const revision = 'a1'.repeat(32);
    assert.equal(parseArgs(['--write', '--expected-revision', revision, 'demo.sv']).expectedRevision, revision);
    assert.equal(parseArgs(['--write', 'demo.sv']).expectedRevision, undefined);
    for (const mode of ['--check', '--preview']) {
        assert.throws(() => parseArgs([mode, '--json', '--expected-revision', revision, 'demo.sv']), /only supported with --write/);
    }
    for (const value of ['', '0'.repeat(63), 'G'.repeat(64), 'A'.repeat(64), '--json']) {
        assert.throws(() => parseArgs(['--write', '--expected-revision', value, 'demo.sv']), /64-character lowercase SHA-256/);
    }
    assert.throws(() => parseArgs(['--write', 'demo.sv', '--expected-revision']), /64-character lowercase SHA-256/);
});

test('JSON 智能体接口返回稳定状态和退出码', t => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-format-json-'));
    t.after(() => fs.rmSync(tempDir, {recursive: true, force: true}));
    const filePath = path.join(tempDir, 'agent.sv');
    fs.writeFileSync(filePath, 'module agent;\nwire a;// agent\nendmodule\n', 'utf8');
    const run = args => {
        let stdout = '';
        let stderr = '';
        const code = main(args, {
            stdout: {write(value) { stdout += value; }},
            stderr: {write(value) { stderr += value; }}
        });
        return {code, payload: stdout ? JSON.parse(stdout) : null, stderr};
    };

    const check = run(['--check', '--json', filePath]);
    assert.equal(check.code, 1);
    assert.equal(check.payload.status, 'formatting-required');
    assert.equal(check.payload.wrote, false);
    assert.equal(check.stderr, '');

    const write = run(['--write', '--json', filePath]);
    assert.equal(write.code, 0);
    assert.equal(write.payload.status, 'formatted');
    assert.equal(write.payload.wrote, true);

    const clean = run(['--check', '--json', filePath]);
    assert.equal(clean.code, 0);
    assert.equal(clean.payload.status, 'unchanged');
    assert.equal(clean.payload.interfaceVersion, 1);
});

test('check 不改文件，write 与 Ctrl+L 共用格式并保持 CRLF', t => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-format-cli-'));
    t.after(() => fs.rmSync(tempDir, {recursive: true, force: true}));
    const filePath = path.join(tempDir, 'demo.sv');
    const original = '\uFEFF' + [
        'module demo;',
        'wire a;// first',
        'wire [7:0] longer_name;// second',
        'endmodule'
    ].join('\r\n');
    fs.writeFileSync(filePath, original, 'utf8');

    const check = formatFile(filePath, {mode: 'check', tabSize: 4, startLine: null, endLine: null});
    assert.equal(check.changed, true);
    assert.equal(fs.readFileSync(filePath, 'utf8'), original);

    const write = formatFile(filePath, {mode: 'write', tabSize: 4, startLine: null, endLine: null});
    assert.equal(write.changed, true);
    const formatted = fs.readFileSync(filePath, 'utf8');
    assert.match(formatted, /wire\s+a\s+;\/\/ first/);
    assert.match(formatted, /wire\s+\[7:0\]\s+longer_name\s+;\/\/ second/);
    assert.equal(formatted.startsWith('\uFEFF'), true);
    assert.equal((formatted.match(/\r\n/g) || []).length, 3);
    assert.equal(/(^|[^\r])\n/.test(formatted), false);

    const clean = formatFile(filePath, {mode: 'check', tabSize: 4, startLine: null, endLine: null});
    assert.equal(clean.changed, false);
});

test('行范围只改指定行，但列位置仍按完整所属声明组计算', t => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-format-range-'));
    t.after(() => fs.rmSync(tempDir, {recursive: true, force: true}));
    const filePath = path.join(tempDir, 'range.v');
    const original = 'module demo;\nwire a;// first\nwire [31:0] much_longer_name;// second\nendmodule\n';
    fs.writeFileSync(filePath, original, 'utf8');

    const result = formatFile(filePath, {mode: 'write', tabSize: 4, startLine: 2, endLine: 2});
    assert.deepEqual(result.changedLines, [2]);
    const lines = fs.readFileSync(filePath, 'utf8').split('\n');
    assert.notEqual(lines[1], 'wire a;// first');
    assert.equal(lines[2], 'wire [31:0] much_longer_name;// second');
});

test('CLI只格式化选中组，长参数不影响它且保留混合换行', t => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-format-groups-'));
    t.after(() => fs.rmSync(tempDir, {recursive: true, force: true}));
    const filePath = path.join(tempDir, 'groups.v');
    const original = 'module demo;\nlocalparam integer P_BIG = REALLY_LONG_EXPRESSION + ANOTHER_LONG_TERM;\r\n\r\nreg a = 0;\nreg b = 0;\r\nendmodule\n';
    fs.writeFileSync(filePath, original);
    formatFile(filePath, {mode: 'write', tabSize: 4, startLine: 4, endLine: 5});
    const actual = fs.readFileSync(filePath, 'utf8');
    assert.ok(actual.startsWith(original.split('reg a')[0]));
    assert.deepEqual(actual.match(/\r\n|\n/g), original.match(/\r\n|\n/g));
    assert.ok(actual.split(/\r?\n/)[3].length < 45);
    assert.equal(formatFile(filePath, {mode: 'check', tabSize: 4, startLine: 4, endLine: 5}).changed, false);
});
