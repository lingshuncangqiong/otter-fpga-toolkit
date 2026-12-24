'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const {
    findModuleReferenceAtOffset,
    maskNonCode,
    parseRtlDocument,
    qualifiedNameAtOffset
} = require('../../src/core/rtl/rtl-parser.js');

const SAMPLE = `
module i2c_edid_slave #(
    parameter string P_EDID_PROFILE = "1920_1080_30"
)(
    input  logic i_clk,
    input  logic i_rst,
    output logic o_slave_busy,
    output logic o_bus_error
);
endmodule

module hdmi_top;
    i2c_edid_slave #(
        .P_EDID_PROFILE ("1920_1080_30")
    ) i2c_edid_slave_U0 (
        .i_clk        (i_sys_clk),
        .i_rst        (~w_clk_200m_locked),
        .o_slave_busy (w_hdmi_rx_edid_busy),
        .o_bus_error  (select_signal(foo(bar), bus[3:0]))
    );
endmodule
`;

test('maskNonCode 保留长度和换行位置', () => {
    const source = 'wire a; // comment\nstring s = "(text)";\n/* block\ncomment */ wire b;';
    const masked = maskNonCode(source);
    assert.equal(masked.length, source.length);
    assert.equal(masked.split('\n').length, source.split('\n').length);
    assert.equal(masked.indexOf('comment'), -1);
    assert.equal(masked.indexOf('(text)'), -1);
    assert.match(masked, /wire a/);
    assert.match(masked, /wire b/);
});

test('解析 module、ANSI port direction 和参数化实例', () => {
    const structure = parseRtlDocument(SAMPLE);
    assert.deepEqual(structure.modules.map(item => item.name), ['i2c_edid_slave', 'hdmi_top']);

    const child = structure.modules[0];
    assert.deepEqual(
        child.ports.map(item => [item.name, item.direction]),
        [
            ['i_clk', 'input'],
            ['i_rst', 'input'],
            ['o_slave_busy', 'output'],
            ['o_bus_error', 'output']
        ]
    );

    const instance = structure.modules[1].instances[0];
    assert.equal(instance.typeName, 'i2c_edid_slave');
    assert.equal(instance.instanceName, 'i2c_edid_slave_U0');
    assert.deepEqual(
        instance.parameterConnections.map(item => item.portName),
        ['P_EDID_PROFILE']
    );
    assert.deepEqual(
        instance.connections.map(item => item.portName),
        ['i_clk', 'i_rst', 'o_slave_busy', 'o_bus_error']
    );
    const resetConnection = instance.connections.find(item => item.portName === 'i_rst');
    assert.equal(SAMPLE.slice(resetConnection.expressionStart, resetConnection.expressionEnd).trim(), '~w_clk_200m_locked');
    const nestedConnection = instance.connections.find(item => item.portName === 'o_bus_error');
    assert.equal(
        SAMPLE.slice(nestedConnection.expressionStart, nestedConnection.expressionEnd).trim(),
        'select_signal(foo(bar), bus[3:0])'
    );
});

test('模块类型和实例名都能解析为同一跨文件跳转目标', () => {
    const structure = parseRtlDocument(SAMPLE);
    const instance = structure.modules[1].instances[0];
    assert.equal(findModuleReferenceAtOffset(structure, instance.typeOffset + 2), instance);
    assert.equal(findModuleReferenceAtOffset(structure, instance.instanceNameOffset + 2), instance);
});

test('非 ANSI Verilog module 也能解析顶层端口方向', () => {
    const source = `
module legacy(a, b, c);
    input wire a, b;
    output reg c;
    function automatic helper;
        input c;
    endfunction
endmodule
`;
    const structure = parseRtlDocument(source);
    assert.deepEqual(
        structure.modules[0].ports.map(item => [item.name, item.direction]),
        [['a', 'input'], ['b', 'input'], ['c', 'output']]
    );
});

test('Vivado 原语 module header 中的条件编译指令不遮断 ANSI 端口', () => {
    const source = `
module BUFG
\`ifdef XIL_TIMING
#(parameter LOC = "UNPLACED")
\`endif
(
    output O,
    input  I
);
endmodule
`;
    const structure = parseRtlDocument(source);
    assert.deepEqual(
        structure.modules[0].ports.map(item => [item.name, item.direction]),
        [['O', 'output'], ['I', 'input']]
    );
});

test('解析 package localparam 和 import，支持 pkg::name 定位', () => {
    const source = `
package cfg_map_pkg;
    localparam integer                          P_MAP_AW                    =   20              ;
    localparam integer                          P_RAM_NUM                   =   8               ;
endpackage

module XCZU7EV_TOP;
    import cfg_map_pkg::*;
    wire [P_RAM_NUM-1:0] w_tbl_ram_en;
    wire [cfg_map_pkg::P_MAP_AW-1:0] w_addr;
endmodule
`;
    const structure = parseRtlDocument(source);
    assert.deepEqual(structure.packages.map(item => item.name), ['cfg_map_pkg']);
    assert.deepEqual(
        structure.packages[0].parameters.map(item => item.name),
        ['P_MAP_AW', 'P_RAM_NUM']
    );
    assert.equal(source.slice(
        structure.packages[0].parameters[1].nameOffset,
        structure.packages[0].parameters[1].nameOffset + 9
    ), 'P_RAM_NUM');
    assert.deepEqual(
        structure.imports.map(item => [item.packageName, item.symbol]),
        [['cfg_map_pkg', '*']]
    );
    const ramOffset = source.indexOf('P_RAM_NUM-1');
    assert.deepEqual(qualifiedNameAtOffset(source, ramOffset + 2), {
        packageName: null,
        symbolName: 'P_RAM_NUM',
        symbolOffset: ramOffset
    });
    const qualifiedOffset = source.indexOf('cfg_map_pkg::P_MAP_AW') + 'cfg_map_pkg::'.length;
    assert.deepEqual(qualifiedNameAtOffset(source, qualifiedOffset + 1), {
        packageName: 'cfg_map_pkg',
        symbolName: 'P_MAP_AW',
        symbolOffset: source.indexOf('P_MAP_AW-1')
    });
});

test('Verilog/SystemVerilog grammar 使用递归连接表达式且不再依赖端口 lookbehind', () => {
    const root = path.resolve(__dirname, '../../editors/vscode');
    for (const name of ['verilog.tmLanguage.json', 'systemverilog.tmLanguage.json']) {
        const grammar = JSON.parse(fs.readFileSync(path.join(root, 'syntaxes', name), 'utf8'));
        const instPort = grammar.repository.inst_ports.patterns[0];
        const multilineInstPort = grammar.repository.inst_ports.patterns[1];
        assert.equal(instPort.name, 'meta.instance.port.connection');
        assert.match(instPort.begin, /A-Za-z_/);
        assert.equal(instPort.patterns[0].include, '#connection_expression');
        assert.ok(
            grammar.repository.connection_expression.patterns.some(
                item => item.name === 'variable.other.port'
            )
        );
        assert.equal(grammar.repository.connection_group.patterns[0].patterns[0].include, '#connection_expression');
        assert.match(new RegExp(instPort.begin).exec('.P_CLK_HZ (')[0], /P_CLK_HZ/);
        const decimalPattern = grammar.repository.constants.patterns.find(
            item => item.match.includes('\\d[\\d_]*')
        );
        assert.equal(new RegExp(decimalPattern.match).exec('50_000_000')[0], '50_000_000');
        assert.equal(multilineInstPort.name, 'meta.instance.port.connection.multiline');
        const multilineBegin = new RegExp(multilineInstPort.begin).exec('    .P_DEBUG_TELEMETRY_ENABLE');
        assert.equal(multilineBegin[2], 'P_DEBUG_TELEMETRY_ENABLE');
        assert.ok(new RegExp(multilineInstPort.end).test('    (P_DEBUG_TELEMETRY_ENABLE)'));
        assert.equal(multilineInstPort.patterns[0].include, '#connection_expression_flat');
        assert.ok(
            grammar.repository.connection_expression_flat.patterns.some(
                item => item.name === 'variable.other.port'
            )
        );
        const assignmentPattern = grammar.repository.signal_assignments.patterns[1];
        const caseAssignment = new RegExp(assignmentPattern.match).exec(
            "            2'b10   : r_outstanding_operation_count <= r_outstanding_operation_count + 1'b1;"
        );
        assert.equal(caseAssignment[2], 'r_outstanding_operation_count');
        assert.equal(assignmentPattern.captures['2'].name, 'variable.other.readwrite');
        const indexedAssignment = new RegExp(assignmentPattern.match).exec('    r_data[index] <= next_data;');
        assert.equal(indexedAssignment[2], 'r_data');
        const variablePattern = grammar.repository.variables.patterns[0];
        assert.equal(variablePattern.name, 'variable.other.read');
        assert.deepEqual(
            [...'posedge i_memory_clk'.matchAll(new RegExp(variablePattern.match, 'g'))].map(match => match[0]),
            ['posedge', 'i_memory_clk']
        );
        assert.equal(grammar.patterns.at(-1).include, '#variables');
        assert.doesNotMatch(JSON.stringify(grammar.repository.inst_ports), /\(\?<=/);
        assert.doesNotMatch(JSON.stringify(grammar.repository.signal_assignments), /\(\?<=/);
    }
});


test('提取模块内外 `include "..." 与 `include <...>，跳过注释与字符串内假指令', () => {
    const source = [
        '// `include "fake_line_comment.svh"',
        '/* `include "fake_block_comment.svh" */',
        'module m;',
        '    localparam string S = "`include \\"fake_string.svh\\"";',
        '    `include "local_defs.svh"',
        '    `include <vendor/global_defs.vh>',
        'endmodule'
    ].join('\n');
    const structure = parseRtlDocument(source);
    assert.equal(structure.includes.length, 2);

    const first = structure.includes[0];
    assert.equal(first.target, 'local_defs.svh');
    assert.equal(first.quote, '"');
    assert.equal(first.line, 4);
    assert.equal(first.startCol, 4);
    assert.equal(first.endCol, 29);
    assert.equal(first.pathStartCol, 14);
    assert.equal(first.pathEndCol, 28);
    assert.equal(source.split('\n')[first.line].slice(first.pathStartCol, first.pathEndCol), 'local_defs.svh');
    assert.equal(source.slice(first.offset, first.offset + (first.endCol - first.startCol)), '`include "local_defs.svh"');

    const second = structure.includes[1];
    assert.equal(second.target, 'vendor/global_defs.vh');
    assert.equal(second.quote, '<>');
    assert.equal(second.line, 5);
    assert.equal(source.split('\n')[second.line].slice(second.pathStartCol, second.pathEndCol), 'vendor/global_defs.vh');
});

test('抽取 .svh/.vh 与容器内 function/task/parameter/localparam/define/typedef/interface/modport 符号', () => {
    const source = [
        '`define CONST_VAL 16',
        '`define ADD_MACRO(a, b) \\',
        '    ((a) + (b))',
        'typedef logic [7:0] byte_t;',
        'typedef enum logic [1:0] {ST_IDLE = 2\'d0, ST_RUN = 2\'d1} state_e;',
        'typedef struct packed {',
        '    logic valid;',
        '    byte_t data;',
        '} packet_t;',
        'localparam int P_A = 1, P_B = 2;',
        'localparam [31:0] P_FONT_ROM [0:511] = \'{default: 32\'d0};',
        'function automatic void do_work(input int x);',
        'endfunction',
        'function state_e next_state(input state_e cur);',
        '    return cur;',
        'endfunction',
        'task automatic run_seq(input logic clk);',
        'endtask',
        'interface axis_if #(parameter W = 8)(input logic clk);',
        '    logic [W-1:0] tdata;',
        '    modport master (output tdata, import function void reset_fn());',
        '    modport slave (input tdata);',
        'endinterface'
    ].join('\n');

    const structure = parseRtlDocument(source);
    const byName = new Map(structure.symbols.map(s => [s.name, s]));

    assert.equal(byName.get('CONST_VAL').kind, 'define');
    assert.equal(byName.get('CONST_VAL').params, null);
    assert.equal(byName.get('ADD_MACRO').kind, 'define');
    assert.deepEqual(byName.get('ADD_MACRO').params, ['a', 'b']);
    assert.equal(byName.get('ADD_MACRO').line, 1);
    assert.equal(byName.get('ADD_MACRO').endLine, 2);

    assert.equal(byName.get('byte_t').kind, 'typedef');
    assert.equal(byName.get('state_e').kind, 'typedef');
    assert.equal(byName.get('state_e').typeKind, 'enum');
    assert.equal(byName.get('ST_IDLE').kind, 'enum_member');
    assert.equal(byName.get('ST_RUN').kind, 'enum_member');
    assert.equal(byName.get('packet_t').kind, 'typedef');
    assert.equal(byName.get('packet_t').typeKind, 'struct');

    assert.equal(byName.get('P_A').kind, 'localparam');
    assert.equal(byName.get('P_B').kind, 'localparam');
    assert.equal(byName.get('P_FONT_ROM').kind, 'localparam');

    assert.equal(byName.get('do_work').kind, 'function');
    assert.equal(byName.get('next_state').kind, 'function');
    assert.equal(byName.get('run_seq').kind, 'task');
    assert.equal(byName.get('do_work').container, null);

    assert.equal(structure.interfaces.length, 1);
    assert.equal(structure.interfaces[0].name, 'axis_if');
    assert.deepEqual(structure.interfaces[0].modports.map(m => m.name), ['master', 'slave']);
    assert.equal(byName.get('axis_if').kind, 'interface');
    assert.equal(byName.get('master').kind, 'modport');
    assert.equal(byName.get('master').container, 'axis_if');
    assert.equal(byName.get('slave').kind, 'modport');
    // modport 内 import function 原型不应产生伪 function 或污染实例
    assert.equal(byName.has('reset_fn'), false);
});

test('parsePackages 挂出多声明 parameter/localparam、typedef、enum、function、task 与 const', () => {
    const source = `
package rich_pkg;
    localparam int P_X = 10, P_Y = 20;
    const logic [7:0] C_TAG = 8'hA5;
    typedef enum logic [1:0] {EFF_IMM = 2'd0, EFF_SOF = 2'd1} eff_e;
    typedef struct packed { logic ok; } hdr_t;
    function automatic logic signed [15:0] scale_val(input logic signed [15:0] v);
        return v >>> 1;
    endfunction
    task automatic log_msg();
    endtask
endpackage
`;
    const structure = parseRtlDocument(source);
    assert.equal(structure.packages.length, 1);
    const pkg = structure.packages[0];
    assert.deepEqual(pkg.parameters.map(p => p.name), ['P_X', 'P_Y']);
    assert.deepEqual(pkg.typedefs.map(t => t.name), ['eff_e', 'hdr_t']);
    assert.deepEqual(pkg.enumMembers.map(e => e.name), ['EFF_IMM', 'EFF_SOF']);
    assert.deepEqual(pkg.functions.map(f => f.name), ['scale_val']);
    assert.deepEqual(pkg.tasks.map(t => t.name), ['log_msg']);
    assert.deepEqual(pkg.constants.map(c => c.name), ['C_TAG']);
    const allNames = pkg.symbols.map(s => s.name);
    for (const expected of ['P_X', 'P_Y', 'C_TAG', 'eff_e', 'EFF_IMM', 'EFF_SOF', 'hdr_t', 'scale_val', 'log_msg']) {
        assert.ok(allNames.includes(expected), `missing ${expected} in pkg.symbols`);
    }
});

test('module 头前导 import、interface.modport 端口方向与无方向包类型不误继承', () => {
    const source = `
module sv_mod import pkg_a::*; import pkg_b::my_t; #(
    parameter int P_W = 8
)(
    input  logic        i_clk,
                        i_en,
    axi_if.master       m_axi,
    pkg_b::my_t         u_cfg,
    output logic [P_W-1:0] o_data
);
endmodule
`;
    const structure = parseRtlDocument(source);
    assert.equal(structure.modules.length, 1);
    const mod = structure.modules[0];
    assert.deepEqual(
        mod.ports.map(p => [p.name, p.direction]),
        [
            ['i_clk', 'input'],
            ['i_en', 'input'],
            ['o_data', 'output']
        ]
    );
});

test('过滤 unique/assert/function/macro 伪例化并支持 .name 与 .* 隐式连接', () => {
    const source = `
\`define GEN_INST(ID) sub_mod u_\`\`ID (.a(a), .b(b));
module top(input logic clk, input logic [1:0] sel, input logic a, output logic y);
    typedef struct packed { logic x; } my_t;
    function automatic int helper_int(int v);
        return v + 1;
    endfunction
    function automatic my_t make_t(logic x);
        make_t.x = x;
    endfunction
    always_comb begin
        unique case (sel)
            2'd0: y = a;
            default: y = 1'b0;
        endcase
        priority if (a) y = 1'b1;
    end
    assert property (@(posedge clk) a |-> y);
    real_child u_real (
        .clk,
        .y(y),
        .*
    );
endmodule
`;
    const structure = parseRtlDocument(source);
    const mod = structure.modules[0];
    assert.equal(mod.instances.length, 1);
    assert.equal(mod.instances[0].typeName, 'real_child');
    assert.equal(mod.instances[0].instanceName, 'u_real');
    assert.deepEqual(
        mod.instances[0].connections.map(c => ({portName: c.portName, implicit: c.implicit, wildcard: Boolean(c.wildcard)})),
        [
            {portName: 'clk', implicit: true, wildcard: false},
            {portName: 'y', implicit: false, wildcard: false},
            {portName: '*', implicit: true, wildcard: true}
        ]
    );
});

test('自包含 ISP 模块与函数头文件夹具：精确提取 L93 include、6 子实例与 26 function + 13 localparam', () => {
    const axisLines = [
        '`timescale 1ns/1ps',
        '// header filler',
        ...Array.from({length: 44}, (_, i) => `// comment line ${i + 3}`),
        'module isp_cnr_bilateral_axis #(',
        '    parameter integer   P_META_DW       = 0,',
        '    parameter integer   P_MAX_WIDTH     = 2048,',
        '    parameter integer   P_MAX_HEIGHT    = 1152,',
        '    localparam integer  P_WIDTH_DW      = $clog2(P_MAX_WIDTH+1),',
        '    localparam integer  P_HEIGHT_DW     = $clog2(P_MAX_HEIGHT+1),',
        '    localparam integer  P_S_SIDE_DW     = 22,',
        '    localparam integer  P_M_SIDE_DW     = 215,',
        '    localparam integer  P_S_USER_DW     = 1 + P_S_SIDE_DW + P_META_DW,',
        '    localparam integer  P_M_USER_DW     = 1 + P_M_SIDE_DW + P_META_DW',
        ')(',
        '    input  logic i_clk,',
        '    input  logic i_rst',
        ');',
        ...Array.from({length: 32}, () => '// body filler'),
        '`include "isp_fixed_math_functions.svh"',
        'isp_window_nxn #(.P_PIXEL_DW(52)) isp_window_nxn_U0 (.i_clk(i_clk));',
        'isp_window_nxn_center_fifo #(.P_DATA_DW(10)) isp_window_nxn_center_fifo_U0 (.i_clk(i_clk));',
        'isp_dehaze_veil_front #(.P_FRAME_WIDTH(P_MAX_WIDTH)) isp_dehaze_veil_front_U0 (.i_clk(i_clk));',
        'isp_cnr_bilateral_filter isp_cnr_bilateral_filter_U0 (.i_clk(i_clk));',
        'user_math_shift #(.P_DATA_DW(3)) user_math_shift_U0 (.i_clk(i_clk));',
        'user_pipeline_flow_control #(.P_IN_DW(1)) user_pipeline_flow_control_U0 (.i_clk(i_clk));',
        'endmodule'
    ];
    const axisDoc = parseRtlDocument(axisLines.join('\n'));
    assert.equal(axisDoc.includes.length, 1);
    assert.equal(axisDoc.includes[0].target, 'isp_fixed_math_functions.svh');
    assert.equal(axisDoc.includes[0].line, 92); // L93 (1-based)
    assert.equal(axisDoc.modules.length, 1);
    assert.equal(axisDoc.modules[0].instances.length, 6);

    const makeFn = (name, extraLines = 0) => [
        `function automatic logic signed [63:0] ${name}(input logic signed [63:0] value);`,
        ...Array.from({length: extraLines}, () => '    // body'),
        `    ${name} = value;`,
        'endfunction'
    ];
    const svhLines = [
        '// math header',
        'localparam integer P_L1 = 1;',
        'localparam integer P_L2 = 2;',
        'localparam integer P_L3 = 3;',
        'localparam integer P_L4 = 4;',
        'localparam integer P_L5 = 5;',
        ...Array.from({length: 22}, () => ''),
        ...makeFn('rha_shift_signed', 15), // line 28 (L29)
        ...Array.from({length: 8}, (_, i) => `localparam integer P_M${i} = ${i};`), // +8 = 13 localparams
        ...Array.from({length: 24}, (_, i) => makeFn(`fn_${i}`, 6)).flat(),
        ...Array.from({length: Math.max(0, 288 - (28 + 18 + 8 + 24 * 9))}, () => ''),
        ...makeFn('lin_pow2_ramp_q12', 4) // line 288 (L289)
    ];
    const svhDoc = parseRtlDocument(svhLines.join('\n'));
    const fns = svhDoc.symbols.filter(s => s.kind === 'function');
    const lps = svhDoc.symbols.filter(s => s.kind === 'localparam');
    assert.equal(fns.length, 26);
    assert.equal(lps.length, 13);
    assert.equal(fns.find(s => s.name === 'rha_shift_signed').line, 28);
    assert.equal(fns.find(s => s.name === 'lin_pow2_ramp_q12').line, 288);
});
