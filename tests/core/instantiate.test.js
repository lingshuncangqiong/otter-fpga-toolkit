'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');

const {
    extractComments,
    genInst,
    parseModule,
    parseParams,
    parsePorts,
    spComma
} = require('../../src/core/rtl/instantiate.js');

test('parseParams 严禁收录 localparam（含单独声明与逗号续写），保留可覆写 parameter', () => {
    const raw = [
        'parameter integer P_META_DW = 0,',
        'parameter [7:0] P_INIT = {4\'hA, 4\'hB},',
        'parameter string P_LABEL = "A, B",',
        'parameter int P_A = 1, P_B = 2,',
        'localparam integer P_WIDTH_DW = $clog2(P_META_DW + 1),',
        'localparam int P_L1 = 10, P_L2 = 20,',
        'parameter pkg::cfg_t P_CFG = pkg::DEFAULT'
    ].join('\n');

    const params = parseParams(raw);
    assert.deepEqual(
        params.map(p => [p.name, p.width, p.value]),
        [
            ['P_META_DW', '', '0'],
            ['P_INIT', '[7:0]', "{4'hA, 4'hB}"],
            ['P_LABEL', '', '"A, B"'],
            ['P_A', '', '1'],
            ['P_B', '', '2'],
            ['P_CFG', '', 'pkg::DEFAULT']
        ]
    );
});

test('spComma 正确处理花括号拼接与字符串内逗号', () => {
    const items = spComma('parameter [7:0] A = {4\'h1, 4\'h2}, parameter string B = "x, y", input logic c');
    assert.equal(items.length, 3);
    assert.match(items[0], /\{4'h1, 4'h2\}/);
    assert.match(items[1], /"x, y"/);
});

test('parseModule 支持 module automatic、前导 import pkg::*;、属性前缀与完整 SV 端口类型', () => {
    const source = `
(* keep_hierarchy = "yes" *)
module automatic sv_demo
import pkg_a::*;
import pkg_b::cfg_t;
#(
    (* mark_debug = "true" *) parameter int P_W = 16,
    localparam int P_HALF = P_W / 2
)(
    // 时钟与复位
    (* X_INTERFACE_INFO = "xilinx.com:signal:clock:1.0 i_clk CLK" *)
    input  logic           i_clk,
    input  integer         shift,
    input  bit [7:0]       mask,
    input  pkg_b::cfg_t    i_cfg,
    input  my_typedef_t    i_user [0:3][0:1],
    axi_if.master          m_axi,
    output int             o_count = 0
);
endmodule
`;
    const mod = parseModule(source);
    assert.ok(mod);
    assert.equal(mod.name, 'sv_demo');
    assert.deepEqual(mod.params.map(p => p.name), ['P_W']);
    assert.deepEqual(
        mod.ports.map(p => [p.dir, p.type, p.width, p.name]),
        [
            ['input', 'logic', '', 'i_clk'],
            ['input', 'integer', '', 'shift'],
            ['input', 'bit', '[7:0]', 'mask'],
            ['input', 'pkg_b::cfg_t', '', 'i_cfg'],
            ['input', 'my_typedef_t', '', 'i_user'],
            ['interface', 'axi_if.master', '', 'm_axi'],
            ['output', 'int', '', 'o_count']
        ]
    );

    mod.comments = extractComments(source, mod);
    const inst = genInst(mod, '    ');
    assert.match(inst, /sv_demo #\(/);
    assert.match(inst, /\.P_W\s+\(P_W/);
    assert.doesNotMatch(inst, /P_HALF/);
    assert.match(inst, /\/\/ 时钟与复位/);
    assert.match(inst, /\.shift\s+\(shift/);
    assert.match(inst, /\.mask\s+\(mask/);
    assert.match(inst, /\.m_axi\s+\(m_axi/);
    assert.match(inst, /\.o_count\s+\(o_count/);
});

test('parseModule 支持非 ANSI Verilog 模块头与端口声明注释提取', () => {
    const source = `
module legacy_blk(i_clk, i_data, o_q);
    // 时钟
    input  wire        i_clk; // clock
    input  wire [7:0]  i_data; // data
    output reg  [7:0]  o_q; // q
    function automatic helper;
        input unused_arg;
    endfunction
endmodule
`;
    const mod = parseModule(source);
    assert.ok(mod);
    assert.equal(mod.name, 'legacy_blk');
    assert.deepEqual(
        mod.ports.map(p => [p.dir, p.type, p.width, p.name]),
        [
            ['input', 'wire', '', 'i_clk'],
            ['input', 'wire', '[7:0]', 'i_data'],
            ['output', 'reg', '[7:0]', 'o_q']
        ]
    );

    mod.comments = extractComments(source, mod);
    const inst = genInst(mod, '    ');
    assert.match(inst, /legacy_blk legacy_blk_U0 \(/);
    assert.match(inst, /\/\/ 时钟/);
    assert.match(inst, /\.i_clk\s+\(i_clk\s+\),\/\/ input\s+wire\s+i_clk; \/\/ clock/);
    assert.match(inst, /\.o_q\s+\(o_q\s+\) \/\/ output\s+reg\s+\[7:0\]\s+o_q; \/\/ q/);
});

test('parsePorts 对紧随 input 后的 interface.modport 与 pkg::type 不错误继承方向', () => {
    const ports = parsePorts('input logic a, b, my_if.master bus, pkg::item_t item, output logic z');
    assert.deepEqual(
        ports.map(p => [p.name, p.dir, p.type]),
        [
            ['a', 'input', 'logic'],
            ['b', 'input', 'logic'],
            ['bus', 'interface', 'my_if.master'],
            ['item', 'interface', 'pkg::item_t'],
            ['z', 'output', 'logic']
        ]
    );
});

test('自包含 isp_cnr_bilateral_axis 夹具：例化参数仅含 3 个 parameter，不含 6 个 localparam', () => {
    const source = `
module isp_cnr_bilateral_axis #(
    parameter integer   P_META_DW       =   0                           ,
    parameter integer   P_MAX_WIDTH     =   2048                        ,
    parameter integer   P_MAX_HEIGHT    =   1152                        ,
    localparam integer  P_WIDTH_DW      =   $clog2(P_MAX_WIDTH+1)       ,
    localparam integer  P_HEIGHT_DW     =   $clog2(P_MAX_HEIGHT+1)      ,
    localparam integer  P_S_SIDE_DW     =   22                          ,
    localparam integer  P_M_SIDE_DW     =   215                         ,
    localparam integer  P_S_USER_DW     =   1 + P_S_SIDE_DW + P_META_DW ,
    localparam integer  P_M_USER_DW     =   1 + P_M_SIDE_DW + P_META_DW
)(
    // 时钟与复位
    input                       i_clk                   ,
    input                       i_rst                   ,
    // 配置端口
    input   [P_WIDTH_DW-1 :0]   i_vi_width              ,
    input   [P_HEIGHT_DW-1:0]   i_vi_height             ,
    input                       i_cfg_cnr_bypass        ,
    input   [8            :0]   i_cfg_cnr_strength      ,
    input   [8            :0]   i_cfg_high_gain         ,
    input   [9            :0]   i_cfg_nr_noise          ,
    input   [11           :0]   i_cfg_cnr_denom_seed    ,
    input   [1            :0]   i_cfg_dh_level          ,
    input                       i_cfg_dh_bank           ,
    // 输入数据流
    input   [47           :0]   s_axis_tdata            ,
    input                       s_axis_tvalid           ,
    output                      s_axis_tready           ,
    input   [P_S_USER_DW-1:0]   s_axis_tuser            ,
    input                       s_axis_tlast            ,
    // 输出数据流
    output  [47           :0]   m_axis_tdata            ,
    output                      m_axis_tvalid           ,
    input                       m_axis_tready           ,
    output  [P_M_USER_DW-1:0]   m_axis_tuser            ,
    output                      m_axis_tlast            ,
    // 独立表口
    input                       i_clk_dh_ram            ,
    input                       i_cfg_dh_ram_en         ,
    input                       i_cfg_dh_ram_we         ,
    input   [10           :0]   i_cfg_dh_ram_addr       ,
    input   [16           :0]   i_cfg_dh_ram_wdata      ,
    output  [16           :0]   o_cfg_dh_ram_rdata
);
endmodule
`;
    const mod = parseModule(source);
    assert.ok(mod);
    assert.equal(mod.name, 'isp_cnr_bilateral_axis');
    assert.deepEqual(mod.params.map(p => p.name), ['P_META_DW', 'P_MAX_WIDTH', 'P_MAX_HEIGHT']);
    assert.equal(mod.ports.length, 27);

    mod.comments = extractComments(source, mod);
    const inst = genInst(mod, '    ');
    assert.match(inst, /\.P_META_DW\b/);
    assert.match(inst, /\.P_MAX_WIDTH\b/);
    assert.match(inst, /\.P_MAX_HEIGHT\b/);
    for (const lp of ['P_WIDTH_DW', 'P_HEIGHT_DW', 'P_S_SIDE_DW', 'P_M_SIDE_DW', 'P_S_USER_DW', 'P_M_USER_DW']) {
        assert.doesNotMatch(inst, new RegExp(`\\.${lp}\\b`), `localparam ${lp} must not appear in instance override`);
    }
});
