'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const {checkEdaCompatText} = require('../../src/core/eda-compat/check');

test('checkEdaCompatText detects package/import, typedef struct/enum, inline for(int), static cast, and ignores comments/strings/sized literals', () => {
    const sv = [
        'package my_pkg;',
        '    typedef enum logic [1:0] { ST_IDLE, ST_RUN } state_t;',
        '    typedef struct packed {',
        '        logic [7:0] data;',
        '    } pkt_t;',
        'endpackage',
        'module demo(',
        '    input  logic       i_clk,',
        '    input  struct { logic a; } i_unpacked,',
        '    output logic [7:0] o_val',
        ');',
        '    import my_pkg::*;',
        '    // package comment_pkg; import fake_pkg::*; for (int c = 0; c < 1; c++) int\'(1)',
        '    localparam string S = "for (int s = 0; s < 1; s++) int\'(2)";',
        '    localparam logic [31:0] P_MASK = 32\'hdead_beef;',
        '    localparam logic [7:0] P_ZERO = \'0;',
        '    always_comb begin',
        '        for (int i = 0; i < 4; i = i + 1) begin',
        '            o_val = 8\'(i) + my_pkg::ST_RUN;',
        '        end',
        '    end',
        'endmodule'
    ].join('\n');

    const res = checkEdaCompatText(sv, {profile: 'portable'});
    assert.equal(res.ok, true);
    assert.equal(res.status, 'warnings');
    assert.equal(res.wrote, false);
    assert.ok(res.byRule['sv-package-import'] >= 3, 'package + import + my_pkg::ST_RUN');
    assert.ok(res.byRule['sv-typedef-struct-enum'] >= 3, 'typedef enum + typedef struct + unpacked struct port');
    assert.equal(res.byRule['sv-for-inline-decl'], 1);
    assert.equal(res.byRule['sv-static-cast'], 1);
    assert.equal(res.byRule['unassigned-output-port'] || 0, 0);

    // Ensure sized literals (32'hdead_beef, '0) and comments/strings did NOT trigger static-cast or for-inline-decl
    assert.ok(!res.diagnostics.some(d => d.line === 13 || d.line === 14 || d.line === 15 || d.line === 16));

    // Vivado profile skips SV subset warnings while still checking unassigned outputs
    const vivadoRes = checkEdaCompatText(sv, {profile: 'vivado'});
    assert.equal(vivadoRes.warnings, 0);
    assert.equal(vivadoRes.status, 'clean');
});

test('checkEdaCompatText catches unassigned output ports (Synth 8-3848) with near-zero false positives', () => {
    const sv = [
        'module m_unassigned(',
        '    input  logic       i_clk,',
        '    output logic [7:0] o_driven_assign,',
        '    output logic [7:0] o_driven_ff,',
        '    output logic [7:0] o_driven_sub,',
        '    output logic [3:0] o_driven_concat,',
        '    output logic       o_driven_slice,',
        '    output logic [7:0] o_read_only_bug,',
        '    output logic [7:0] o_never_touched',
        ');',
        '    logic [7:0] w_dbg;',
        '    assign o_driven_assign = 8\'d1;',
        '    assign o_driven_slice[0] = i_clk;',
        '    assign w_dbg = (o_read_only_bug <= 8\'d5) ? o_read_only_bug : 8\'d0;',
        '    always_ff @(posedge i_clk) begin',
        '        if (w_dbg[0]) o_driven_ff <= 8\'d2;',
        '        else {o_driven_concat} <= 4\'d3;',
        '    end',
        '    child u0(.clk(i_clk), .out_p(o_driven_sub));',
        'endmodule'
    ].join('\n');

    const res = checkEdaCompatText(sv, {profile: 'vivado'});
    assert.equal(res.ok, true);
    assert.equal(res.status, 'warnings');
    const flaggedPorts = res.diagnostics.map(d => d.port).sort();
    assert.deepEqual(flaggedPorts, ['o_never_touched', 'o_read_only_bug']);
    assert.equal(res.byRule['unassigned-output-port'], 2);

    // strict=true turns warnings into violations (ok: false)
    const strictRes = checkEdaCompatText(sv, {profile: 'vivado', strict: true});
    assert.equal(strictRes.ok, false);
    assert.equal(strictRes.status, 'violations');
});

test('checkEdaCompatText skips modules with `include, empty bodies, blackbox, or .* wildcard', () => {
    const sv = [
        'module m_empty(input logic i_clk, output logic o_y);',
        'endmodule',
        '(* black_box *)',
        'module m_blackbox(input logic i_clk, output logic o_y);',
        '    localparam int P = 1;',
        'endmodule',
        'module m_has_include(input logic i_clk, output logic o_y);',
        '    `include "body_assign.svh"',
        '    wire w = i_clk;',
        'endmodule',
        'module m_wildcard(input logic i_clk, output logic o_y);',
        '    sub u0(.*);',
        'endmodule'
    ].join('\n');

    const res = checkEdaCompatText(sv, {profile: 'portable'});
    assert.equal(res.warnings, 0);
    assert.equal(res.status, 'clean');
});

test('checkEdaCompatText completes 1000-line scan well under 50ms', () => {
    checkEdaCompatText('module warmup(input wire i_a, output wire o_y); assign o_y = i_a; endmodule', {profile: 'portable'});
    const lines = ['module big_perf(input logic i_clk, output logic [7:0] o_y);'];
    for (let i = 0; i < 1000; i++) {
        lines.push(`    logic [7:0] w_sig_${i}; assign w_sig_${i} = 8'd${i & 0xff};`);
    }
    lines.push('    assign o_y = w_sig_0;', 'endmodule');
    const source = lines.join('\n');
    const t0 = performance.now();
    const res = checkEdaCompatText(source, {profile: 'portable'});
    const elapsed = performance.now() - t0;
    const budgetMs = process.env.CI ? 250 : 50;
    assert.equal(res.warnings, 0);
    assert.ok(elapsed < budgetMs, `Expected <${budgetMs}ms, got ${elapsed.toFixed(2)}ms`);
});

test('checkEdaCompatText supports ANSI output default initializers, shift-assigns, inc/dec, and unique/priority/wait headers', () => {
    const sv = [
        'module m_ops #(',
        '    parameter int P_W = 8',
        ') (',
        '    input  logic             i_clk,',
        '    output logic [P_W-1:0]   o_ansi_init = 8\'d0,',
        '    output logic [P_W-1:0]   o_shl,',
        '    output logic [P_W-1:0]   o_shla,',
        '    output logic [P_W-1:0]   o_shr,',
        '    output logic [P_W-1:0]   o_shra,',
        '    output logic [P_W-1:0]   o_post_inc,',
        '    output logic [P_W-1:0]   o_pre_inc,',
        '    output logic [P_W-1:0]   o_post_dec,',
        '    output logic [P_W-1:0]   o_pre_dec,',
        '    output logic             o_ok1,',
        '    output logic             o_ok2,',
        '    output logic             o_ok3,',
        '    output logic             o_ok4,',
        '    output logic             o_bug_unique_if,',
        '    output logic             o_bug_priority_if,',
        '    output logic             o_bug_unique_case,',
        '    output logic             o_bug_wait',
        ');',
        '    always_ff @(posedge i_clk) begin',
        '        o_shl <<= 1;',
        '        o_shla <<<= 1;',
        '        o_shr >>= 1;',
        '        o_shra >>>= 1;',
        '        o_post_inc++;',
        '        ++o_pre_inc;',
        '        o_post_dec--;',
        '        --o_pre_dec;',
        '    end',
        '    always_comb begin',
        '        unique if (o_bug_unique_if) o_ok1 = 1\'b1;',
        '        else priority if (o_bug_priority_if) o_ok2 = 1\'b1;',
        '        else begin o_ok1 = 1\'b0; o_ok2 = 1\'b0; end',
        '        unique0 case (o_bug_unique_case)',
        '            1\'b1: o_ok3 = 1\'b1;',
        '            default: o_ok3 = 1\'b0;',
        '        endcase',
        '    end',
        '    initial begin',
        '        wait (o_bug_wait) o_ok4 = 1\'b1;',
        '    end',
        'endmodule'
    ].join('\n');

    const res = checkEdaCompatText(sv, {profile: 'vivado'});
    const flaggedPorts = res.diagnostics.map(d => d.port).sort();
    assert.deepEqual(flaggedPorts, ['o_bug_priority_if', 'o_bug_unique_case', 'o_bug_unique_if', 'o_bug_wait']);
});

test('checkEdaCompatText errors on unbalanced conditionals and module-scope duplicate declarations without Vivado', () => {
    const unbalanced = [
        'module m_pre(input wire i_a, output wire o_y);',
        '`ifdef USE_A',
        '    assign o_y = i_a;',
        '`else',
        '    assign o_y = 1\'b0;',
        '`else',
        '`endif',
        '`endif',
        '// `ifdef IN_COMMENT',
        '`define M_IFDEF `ifdef',
        'endmodule',
        '`ifndef NEVER_CLOSED'
    ].join('\n');
    const pre = checkEdaCompatText(unbalanced, {profile: 'vivado'});
    assert.equal(pre.ok, false);
    assert.equal(pre.status, 'violations');
    assert.deepEqual(pre.diagnostics.filter(d => d.severity === 'error').map(d => d.line), [6, 8, 12]);
    assert.equal(pre.byRule['preprocessor-unbalanced'], 3);

    const dup = [
        'module m_dup #(parameter P_W = 4) (',
        '    input  wire           i_clk,',
        '    output reg  [P_W-1:0] o_q',
        ');',
        'wire           w_underflow;',
        'reg  [1:0]     r_a, r_b;',
        '(* keep = "true" *) wire w_underflow;',
        'reg  [P_W-1:0] o_q;',
        '`ifdef CFG_A',
        'localparam integer P_K = 1;',
        '`elsif CFG_B',
        'localparam integer P_K = 2;',
        '`else',
        'localparam integer P_K = 3;',
        '`endif',
        '`ifndef CFG_A',
        'wire           w_cfg;',
        '`endif',
        '`ifdef CFG_A',
        'wire           w_cfg;',
        '`endif',
        'wire           w_out;',
        '`ifdef DBG',
        'wire           w_out;',
        '`endif',
        'generate if (P_W > 2) begin : g_hi',
        '    wire w_loc;',
        'end else begin : g_lo',
        '    wire w_loc;',
        'end endgenerate',
        'function automatic [1:0] f_pass(input [1:0] a); reg [1:0] r_a; begin r_a = a; f_pass = r_a; end endfunction',
        'always @(posedge i_clk) begin : p_seq integer r_b; o_q <= {P_W{w_underflow}}; end',
        'integer i, i;',
        'endmodule',
        'module m_non_ansi(i_a, o_b); input i_a; output o_b; reg o_b; always @* o_b = i_a; endmodule'
    ].join('\n');
    const res = checkEdaCompatText(dup, {profile: 'vivado'});
    assert.equal(res.ok, false);
    assert.deepEqual(res.diagnostics.filter(d => d.rule === 'duplicate-declaration').map(d => [d.line, d.port]),
        [[7, 'w_underflow'], [24, 'w_out'], [33, 'i']]);
    assert.deepEqual(res.diagnostics.filter(d => d.rule === 'ansi-port-redeclared').map(d => [d.line, d.severity]), [[8, 'warning']]);
    assert.equal(res.errors, 3);
});