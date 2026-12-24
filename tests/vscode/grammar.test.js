'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const SYNTAX_DIR = path.resolve(__dirname, '../../editors/vscode/syntaxes');
const svGrammar = JSON.parse(fs.readFileSync(path.join(SYNTAX_DIR, 'systemverilog.tmLanguage.json'), 'utf8'));
const vGrammar = JSON.parse(fs.readFileSync(path.join(SYNTAX_DIR, 'verilog.tmLanguage.json'), 'utf8'));

function expandPatterns(patterns, repository, seen = new Set()) {
    const out = [];
    for (const entry of patterns || []) {
        if (entry.include) {
            const key = entry.include.startsWith('#') ? entry.include.slice(1) : entry.include;
            if (seen.has(key)) continue;
            const repoEntry = repository[key];
            if (!repoEntry) throw new Error(`Missing repository entry: ${entry.include}`);
            const nextSeen = new Set(seen);
            nextSeen.add(key);
            out.push(...expandPatterns(repoEntry.patterns || [repoEntry], repository, nextSeen));
        } else {
            out.push(entry);
        }
    }
    return out;
}

function collectCaptureTokens(line, lineIdx, matchResult, captures, baseScopes, repository, outTokens) {
    if (!captures) return;
    const entries = Object.entries(captures)
        .map(([idxStr, spec]) => [Number(idxStr), spec])
        .filter(([idx]) => Number.isInteger(idx) && matchResult.indices[idx])
        .sort((a, b) => a[0] - b[0]);

    for (const [idx, spec] of entries) {
        const [start, end] = matchResult.indices[idx];
        if (start >= end) continue;
        const nextScopes = spec.name ? [...baseScopes, spec.name] : [...baseScopes];
        if (spec.patterns) {
            tokenizeSpan(line.slice(0, end), lineIdx, start, spec.patterns, nextScopes, repository, outTokens);
        } else if (spec.name) {
            outTokens.push({
                line: lineIdx,
                start,
                end,
                text: line.slice(start, end),
                scopes: nextScopes
            });
        }
    }
}

function tokenizeSpan(line, lineIdx, startPos, patterns, baseScopes, repository, outTokens) {
    const flat = expandPatterns(patterns, repository);
    let pos = startPos;
    while (pos <= line.length) {
        let best = null;
        for (let order = 0; order < flat.length; order++) {
            const rule = flat[order];
            const regexSrc = rule.match || rule.begin;
            if (!regexSrc) continue;
            const re = new RegExp(regexSrc, 'gd');
            re.lastIndex = pos;
            const m = re.exec(line);
            if (!m) continue;
            if (!best || m.index < best.match.index) {
                best = {rule, order, match: m};
                if (m.index === pos) break;
            }
        }
        if (!best) break;
        const m = best.match;
        const rule = best.rule;
        const mEnd = m.index + m[0].length;
        if (rule.captures) {
            collectCaptureTokens(line, lineIdx, m, rule.captures, baseScopes, repository, outTokens);
        } else if (rule.name && mEnd > m.index) {
            outTokens.push({
                line: lineIdx,
                start: m.index,
                end: mEnd,
                text: m[0],
                scopes: [...baseScopes, rule.name]
            });
        }
        pos = mEnd > pos ? mEnd : pos + 1;
    }
}

/**
 * Faithful sequential TextMate tokenizer (leftmost match wins, rule order breaks ties,
 * supports multi-line begin/end stacks, captures, and nested capture patterns).
 */
function tokenizeDocument(grammar, text) {
    const lines = text.split(/\r?\n/);
    const tokens = [];
    const stack = [{patterns: grammar.patterns, end: null, endCaptures: null, scopes: [grammar.scopeName]}];

    for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
        const line = lines[lineIdx];
        let pos = 0;
        let guard = 0;

        while (pos <= line.length) {
            if (++guard > 5000) {
                throw new Error(`Tokenizer exceeded iteration guard on line ${lineIdx + 1}: ${line}`);
            }
            const top = stack[stack.length - 1];
            const activeRules = expandPatterns(top.patterns, grammar.repository);
            let best = null;

            if (top.end) {
                const endRe = new RegExp(top.end, 'gd');
                endRe.lastIndex = pos;
                const em = endRe.exec(line);
                if (em) {
                    best = {kind: 'end', match: em};
                }
            }

            for (let i = 0; i < activeRules.length; i++) {
                const rule = activeRules[i];
                const src = rule.match || rule.begin;
                if (!src) continue;
                const re = new RegExp(src, 'gd');
                re.lastIndex = pos;
                const m = re.exec(line);
                if (!m) continue;
                if (!best || m.index < best.match.index) {
                    best = {kind: rule.begin ? 'begin' : 'match', rule, match: m};
                    if (m.index === pos) break;
                }
            }

            if (!best) break;

            const m = best.match;
            const mEnd = m.index + m[0].length;

            if (best.kind === 'end') {
                if (top.endCaptures) {
                    collectCaptureTokens(line, lineIdx, m, top.endCaptures, top.scopes, grammar.repository, tokens);
                } else if (mEnd > m.index) {
                    tokens.push({
                        line: lineIdx,
                        start: m.index,
                        end: mEnd,
                        text: m[0],
                        scopes: [...top.scopes]
                    });
                }
                stack.pop();
                pos = mEnd;
                continue;
            }

            if (best.kind === 'begin') {
                const nextScopes = best.rule.name ? [...top.scopes, best.rule.name] : [...top.scopes];
                const captures = best.rule.beginCaptures || best.rule.captures;
                if (captures) {
                    collectCaptureTokens(line, lineIdx, m, captures, nextScopes, grammar.repository, tokens);
                } else if (mEnd > m.index) {
                    tokens.push({
                        line: lineIdx,
                        start: m.index,
                        end: mEnd,
                        text: m[0],
                        scopes: nextScopes
                    });
                }
                stack.push({
                    patterns: best.rule.patterns || [],
                    end: best.rule.end,
                    endCaptures: best.rule.endCaptures || best.rule.captures || null,
                    scopes: nextScopes
                });
                pos = mEnd > pos ? mEnd : pos + 1;
                continue;
            }

            if (best.rule.captures) {
                collectCaptureTokens(line, lineIdx, m, best.rule.captures, top.scopes, grammar.repository, tokens);
            } else if (best.rule.name && mEnd > m.index) {
                tokens.push({
                    line: lineIdx,
                    start: m.index,
                    end: mEnd,
                    text: m[0],
                    scopes: [...top.scopes, best.rule.name]
                });
            }
            pos = mEnd > pos ? mEnd : pos + 1;
        }
    }

    return tokens;
}

function findTokens(tokens, text, lineIdx = null) {
    return tokens.filter(t => t.text === text && (lineIdx === null || t.line === lineIdx));
}

function hasScopePrefix(token, prefix) {
    return token.scopes.some(s => s === prefix || s.startsWith(`${prefix}.`));
}

test('两份语法 JSON 合法、无后行断言且 35 组 [0] 无 ReDoS（< 50ms）', () => {
    const compileAll = (obj, label) => {
        if (!obj || typeof obj !== 'object') return;
        if (Array.isArray(obj)) {
            for (const item of obj) compileAll(item, label);
            return;
        }
        for (const key of ['match', 'begin', 'end']) {
            if (typeof obj[key] === 'string') {
                assert.doesNotThrow(() => new RegExp(obj[key]), `${label} invalid ${key}: ${obj[key]}`);
                assert.doesNotMatch(obj[key], /\(\?<=/, `${label} forbidden lookbehind in ${key}: ${obj[key]}`);
            }
        }
        for (const val of Object.values(obj)) compileAll(val, label);
    };

    compileAll(svGrammar, 'systemverilog.tmLanguage.json');
    compileAll(vGrammar, 'verilog.tmLanguage.json');

    const redosAssign = `    a${'[0]'.repeat(35)};`;
    const redosFunc = `    function automatic logic ${'[0]'.repeat(35)} calc(input int x);`;

    for (const [label, grammar] of [['sv', svGrammar], ['v', vGrammar]]) {
        for (const pattern of grammar.repository.signal_assignments.patterns) {
            const re = new RegExp(pattern.match);
            const t0 = performance.now();
            const hit = re.exec(redosAssign);
            const elapsed = performance.now() - t0;
            assert.equal(hit, null, `${label} signal_assignments should not match line without =/<=`);
            assert.ok(elapsed < 50, `${label} signal_assignments ReDoS took ${elapsed.toFixed(2)}ms`);
        }

        const fnRule = grammar.repository.module_names.patterns.find(p => p.match && p.match.includes('function|task'));
        const fnRe = new RegExp(fnRule.match);
        const t1 = performance.now();
        const fnHit = fnRe.exec(redosFunc);
        const fnElapsed = performance.now() - t1;
        assert.equal(fnHit && fnHit[2], 'calc');
        assert.ok(fnElapsed < 50, `${label} function rule took ${fnElapsed.toFixed(2)}ms`);

        const t2 = performance.now();
        const toks = tokenizeDocument(grammar, redosAssign);
        const tokElapsed = performance.now() - t2;
        assert.ok(toks.length > 0);
        assert.ok(tokElapsed < 50, `${label} full sequential tokenize on 35 [0] took ${tokElapsed.toFixed(2)}ms`);
    }
});

test('截图场景与全部数值/位字面量统一命中 constant.numeric.* 且 0 个命中 constant.language', () => {
    const snippet = [
        'module ram_map #(',
        '    parameter integer                       P_IN_AW     =   32          ,// 上游输入字节地址位宽',
        '    parameter [P_RAM_NUM*P_MAP_AW-1:0]      P_RAM_SIZE  =   { 20\'h0_4000, 20\'h0_4000 }',
        ') (',
        '    input  wire                             i_clk,',
        '    input  wire                             i_rst = 1\'b0',
        ');',
        '    localparam X = 1;',
        '    reg                    ri_en   = 1\'b0 ;',
        '    reg [P_MAP_AW-1:0]     ri_addr = {P_MAP_AW{1\'b0}} ;',
        '    wire [63:0] w_s = 64\'sd0;',
        '    wire [7:0]  w_fill0 = \'0;',
        '    wire [7:0]  w_fill1 = \'1;',
        '    wire [7:0]  w_fillx = \'x;',
        '    wire [7:0]  w_fillz = \'z;',
        '    wire [7:0]  w_hex   = \'hFF;',
        '    real        r_flt   = 1.5e-3;',
        '    always @(*) begin',
        '        if (ri_en == 1\'b1) ri_addr = \'0;',
        '        else ri_addr = \'1;',
        '    end',
        'endmodule'
    ].join('\n');

    for (const [label, grammar, numericScope] of [
        ['sv', svGrammar, 'constant.numeric.systemverilog'],
        ['v', vGrammar, 'constant.numeric.verilog']
    ]) {
        const tokens = tokenizeDocument(grammar, snippet);

        // 0 tokens may carry constant.language
        const badLangTokens = tokens.filter(t => t.scopes.includes('constant.language'));
        assert.deepEqual(badLangTokens, [], `${label} must have 0 constant.language tokens`);

        for (const literal of ['32', '20\'h0_4000', '1\'b0', '1\'b1', '\'0', '\'1', '\'x', '\'z', '64\'sd0', '\'hFF', '1.5e-3', '63', '7']) {
            const matched = findTokens(tokens, literal);
            assert.ok(matched.length > 0, `${label} must tokenize ${literal} intact without truncation`);
            for (const tok of matched) {
                assert.equal(tok.scopes.at(-1), numericScope, `${label} ${literal} must be ${numericScope}`);
            }
        }

        // [P_RAM_NUM*P_MAP_AW-1:0] and [P_MAP_AW-1:0]: 1 and 0 are constant.numeric.*
        for (const digit of ['1', '0']) {
            const line2Hits = findTokens(tokens, digit, 2);
            const line9Hits = findTokens(tokens, digit, 9);
            assert.equal(line2Hits.length, 1, `${label} line 2 must contain ${digit}`);
            assert.equal(line9Hits.length, 1, `${label} line 9 must contain ${digit}`);
            assert.equal(line2Hits[0].scopes.at(-1), numericScope);
            assert.equal(line9Hits[0].scopes.at(-1), numericScope);
        }

        // parameter/localparam and reg/input/wire keep declaration scopes (never stolen as LHS readwrite)
        for (const modKw of ['parameter', 'localparam']) {
            const hits = findTokens(tokens, modKw);
            assert.ok(hits.length > 0);
            for (const tok of hits) {
                assert.equal(tok.scopes.at(-1), 'storage.modifier', `${label} ${modKw} must be storage.modifier`);
            }
        }
        for (const typeKw of ['reg', 'wire', 'input', 'integer']) {
            const hits = findTokens(tokens, typeKw);
            assert.ok(hits.length > 0);
            for (const tok of hits) {
                assert.equal(tok.scopes.at(-1), 'storage.type', `${label} ${typeKw} must be storage.type`);
            }
        }

        // ri_en / ri_addr in `reg ri_en = 1'b0 ;` stay variable.other.read (not shadowed)
        assert.equal(findTokens(tokens, 'ri_en', 8)[0].scopes.at(-1), 'variable.other.read');
        assert.equal(findTokens(tokens, 'ri_addr', 9)[0].scopes.at(-1), 'variable.other.read');
        // ri_addr in `else ri_addr = '1;` gets variable.other.readwrite and `else` stays keyword.control
        assert.equal(findTokens(tokens, 'else', 19)[0].scopes.at(-1), 'keyword.control');
        assert.equal(findTokens(tokens, 'ri_addr', 19)[0].scopes.at(-1), 'variable.other.readwrite');
    }
});

test('顶层优先级修复：module/interface/package/function/task/import/assign/else 不再被 #keywords 遮蔽', () => {
    const svCode = [
        'package my_pkg;',
        '    localparam int P_W = 8;',
        'endpackage',
        'interface bus_if(input logic i_clk);',
        '    logic vld;',
        '    modport master(output vld);',
        'endinterface',
        'module foo(',
        '    input  logic i_clk,',
        '    output logic o_y',
        ');',
        '    import my_pkg::*;',
        '    function automatic int bar(input int x);',
        '        return x + 1;',
        '    endfunction',
        '    function automatic logic [P_W-1:0] calc_val(input int x);',
        '        return x[P_W-1:0];',
        '    endfunction',
        '    function [7:0] raw_range_fn(input [7:0] a);',
        '        raw_range_fn = a;',
        '    endfunction',
        '    task automatic t_clr(output logic y);',
        '        y = 1\'b0;',
        '    endtask',
        '    wire w_a;',
        '    reg  r_x;',
        '    assign w_a[0] = 1\'b0;',
        '    always_ff @(posedge i_clk) begin',
        '        if (w_a) r_x <= 1\'b0;',
        '        else r_x <= 1\'b1;',
        '    end',
        '    always_comb begin',
        '        case (w_a)',
        '            1\'b0 : r_x = 1\'b0;',
        '            default: r_x <= 1\'b1;',
        '        endcase',
        '        unique case (w_a)',
        '            1\'b1 : r_x <= 1\'b0;',
        '        endcase',
        '    end',
        '    sub_mod #(.P_W(32), .P_RST(1\'b0)) u_sub (.i_clk(i_clk), .o_y(\'0));',
        '    leaf_mod u_leaf (.a(w_a));',
        'endmodule'
    ].join('\n');

    const tokens = tokenizeDocument(svGrammar, svCode);

    // package / interface / module names
    assert.equal(findTokens(tokens, 'package', 0)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'my_pkg', 0)[0].scopes.at(-1), 'entity.name.type');
    assert.equal(findTokens(tokens, 'interface', 3)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'bus_if', 3)[0].scopes.at(-1), 'entity.name.type');
    assert.equal(findTokens(tokens, 'modport', 5)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'module', 7)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'foo', 7)[0].scopes.at(-1), 'entity.name.type');

    // import pkg::*
    assert.equal(findTokens(tokens, 'import', 11)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'my_pkg', 11)[0].scopes.at(-1), 'entity.name.type');
    assert.equal(findTokens(tokens, '::', 11)[0].scopes.at(-1), 'keyword.operator');

    // function / task names
    assert.equal(findTokens(tokens, 'function', 12)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'bar', 12)[0].scopes.at(-1), 'entity.name.function');
    assert.equal(findTokens(tokens, 'calc_val', 15)[0].scopes.at(-1), 'entity.name.function');
    assert.equal(findTokens(tokens, 'raw_range_fn', 18)[0].scopes.at(-1), 'entity.name.function');
    assert.equal(findTokens(tokens, 'task', 21)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 't_clr', 21)[0].scopes.at(-1), 'entity.name.function');

    // assign & else & case-item assignments keep keyword + LHS readwrite + numeric literal
    assert.equal(findTokens(tokens, 'assign', 26)[0].scopes.at(-1), 'keyword.control.conditional');
    assert.equal(findTokens(tokens, 'w_a', 26)[0].scopes.at(-1), 'variable.other.readwrite');
    assert.equal(findTokens(tokens, '1\'b0', 26)[0].scopes.at(-1), 'constant.numeric.systemverilog');

    assert.equal(findTokens(tokens, 'if', 28)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'r_x', 28)[0].scopes.at(-1), 'variable.other.readwrite');

    assert.equal(findTokens(tokens, 'else', 29)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'r_x', 29)[0].scopes.at(-1), 'variable.other.readwrite');
    assert.equal(findTokens(tokens, '1\'b1', 29)[0].scopes.at(-1), 'constant.numeric.systemverilog');

    assert.equal(findTokens(tokens, 'default', 34)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, ':', 34)[0].scopes.at(-1), 'keyword.operator');
    assert.equal(findTokens(tokens, 'r_x', 34)[0].scopes.at(-1), 'variable.other.readwrite');

    // unique case must not be misidentified as module instantiation
    assert.equal(findTokens(tokens, 'unique', 36)[0].scopes.at(-1), 'keyword.control');
    assert.equal(findTokens(tokens, 'case', 36)[0].scopes.at(-1), 'keyword.control');

    // module instantiations & port connections
    assert.equal(findTokens(tokens, 'sub_mod', 40)[0].scopes.at(-1), 'entity.name.tag.instance');
    assert.equal(findTokens(tokens, 'u_sub', 40)[0].scopes.at(-1), 'entity.name.type.instance');
    assert.equal(findTokens(tokens, 'P_W', 40)[0].scopes.at(-1), 'entity.name.function');
    assert.equal(findTokens(tokens, '32', 40)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, '1\'b0', 40)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, '\'0', 40)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, 'leaf_mod', 41)[0].scopes.at(-1), 'entity.name.tag.instance');
    assert.equal(findTokens(tokens, 'u_leaf', 41)[0].scopes.at(-1), 'entity.name.type.instance');

    assert.equal(tokens.filter(t => t.scopes.includes('constant.language')).length, 0);
});

test('Verilog (.v) 与 SystemVerilog (.sv) 对共通语法元素保持一致且不误匹配', () => {
    const sharedRtl = [
        '`include "defs.vh"',
        '`define USE_FAST `true',
        'module top_v(',
        '    input  wire       i_clk,',
        '    output reg  [7:0] o_data',
        ');',
        '    parameter  P_WIDTH = 8;',
        '    localparam P_INIT  = 1\'b0;',
        '    function [7:0] add_one(input [7:0] v);',
        '        add_one = v + 8\'d1;',
        '    endfunction',
        '    wire w_en;',
        '    assign w_en = 1\'b1;',
        '    always @(posedge i_clk) begin',
        '        if (w_en) o_data <= add_one(8\'h0A);',
        '        else o_data <= \'0;',
        '    end',
        '    // reg fake = 1\'b0;',
        '    localparam S = "assign x = 1\'b0;";',
        '    reg_en = 1\'b0;',
        'endmodule'
    ].join('\n');

    const svTokens = tokenizeDocument(svGrammar, sharedRtl);
    const vTokens = tokenizeDocument(vGrammar, sharedRtl);

    const summarize = (tokens) => tokens.map(t => ({
        line: t.line,
        text: t.text,
        leaf: t.scopes.at(-1).replace(/\.(systemverilog|verilog)$/, '')
    }));

    assert.deepEqual(summarize(vTokens), summarize(svTokens));

    // Check specific subtle tokens on Verilog & SystemVerilog alike
    for (const tokens of [svTokens, vTokens]) {
        assert.equal(findTokens(tokens, 'top_v', 2)[0].scopes.at(-1), 'entity.name.type');
        assert.equal(findTokens(tokens, 'parameter', 6)[0].scopes.at(-1), 'storage.modifier');
        assert.equal(findTokens(tokens, 'localparam', 7)[0].scopes.at(-1), 'storage.modifier');
        assert.equal(findTokens(tokens, 'add_one', 8)[0].scopes.at(-1), 'entity.name.function');
        assert.equal(findTokens(tokens, 'assign', 12)[0].scopes.at(-1), 'keyword.control.conditional');
        assert.equal(findTokens(tokens, 'w_en', 12)[0].scopes.at(-1), 'variable.other.readwrite');
        assert.equal(findTokens(tokens, 'else', 15)[0].scopes.at(-1), 'keyword.control');
        assert.equal(findTokens(tokens, 'o_data', 15)[0].scopes.at(-1), 'variable.other.readwrite');
        // Keyword-prefixed identifier `reg_en = 1'b0;` is still matched as readwrite LHS
        assert.equal(findTokens(tokens, 'reg_en', 19)[0].scopes.at(-1), 'variable.other.readwrite');
        assert.ok(hasScopePrefix(findTokens(tokens, '1\'b0', 19)[0], 'constant.numeric'));
        // Preprocessor `true stays constant.language.preprocessor (NOT constant.language)
        assert.equal(findTokens(tokens, '`true', 1)[0].scopes.at(-1), 'constant.language.preprocessor');
        assert.equal(tokens.filter(t => t.scopes.includes('constant.language')).length, 0);
    }
});

test('边界保护：不完整的 reg = 1\'b0 / cast 13\'(...) / 1\'bx / 1\'bz / 字符串转义', () => {
    const edgeCode = [
        'module m;',
        '    reg = 1\'b0;',
        '    logic [12:0] y = 13\'(a + 1\'bx + 1\'bz);',
        '    string s = "escaped \\"1\'b0\\" quote";',
        '    reg [7:0] sig = 8\'hA_5;',
        '    reg [7:0] unc = \'hF_0;',
        '    my_mod #(',
        '        .P_W(32),',
        '        .P_RST(1\'b0)',
        '    ) u_ml (',
        '        .i_clk(i_clk)',
        '    );',
        '    pos_mod #((a + b), 1\'b0) u_pos (.i_clk(i_clk));',
        '    obj_mod #(.P_W(obj.fn(x))) u_obj (.i_clk(i_clk));',
        'endmodule'
    ].join('\n');

    const tokens = tokenizeDocument(svGrammar, edgeCode);
    assert.equal(findTokens(tokens, 'reg', 1)[0].scopes.at(-1), 'storage.type');
    assert.equal(findTokens(tokens, '13', 2)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, '1\'bx', 2)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, '1\'bz', 2)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, '8\'hA_5', 4)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, '\'hF_0', 5)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.ok(findTokens(tokens, '\\"', 3).every(t => t.scopes.includes('constant.character.escape.systemverilog')));

    // Multi-line parameterized, positional, and nested call inside #(...)
    assert.equal(findTokens(tokens, 'my_mod', 6)[0].scopes.at(-1), 'entity.name.tag.instance');
    assert.equal(findTokens(tokens, 'P_W', 7)[0].scopes.at(-1), 'entity.name.function');
    assert.equal(findTokens(tokens, '32', 7)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, 'P_RST', 8)[0].scopes.at(-1), 'entity.name.function');
    assert.equal(findTokens(tokens, '1\'b0', 8)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, 'u_ml', 9)[0].scopes.at(-1), 'entity.name.type.instance');
    assert.equal(findTokens(tokens, 'i_clk', 10)[0].scopes.at(-1), 'entity.name.function');

    assert.equal(findTokens(tokens, 'pos_mod', 12)[0].scopes.at(-1), 'entity.name.tag.instance');
    assert.equal(findTokens(tokens, '1\'b0', 12)[0].scopes.at(-1), 'constant.numeric.systemverilog');
    assert.equal(findTokens(tokens, 'u_pos', 12)[0].scopes.at(-1), 'entity.name.type.instance');
    assert.equal(findTokens(tokens, 'i_clk', 12)[0].scopes.at(-1), 'entity.name.function');

    assert.equal(findTokens(tokens, 'obj_mod', 13)[0].scopes.at(-1), 'entity.name.tag.instance');
    assert.equal(findTokens(tokens, 'P_W', 13)[0].scopes.at(-1), 'entity.name.function');
    assert.equal(findTokens(tokens, 'fn', 13)[0].scopes.at(-1), 'variable.other.port');
    assert.equal(findTokens(tokens, 'u_obj', 13)[0].scopes.at(-1), 'entity.name.type.instance');

    assert.equal(tokens.filter(t => t.scopes.includes('constant.language')).length, 0);
});
