'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const {removeOwnedDirectory} = require('../../scripts/owned-output.cjs');
const {checkNamingText, checkNamingFile} = require('../../src/core/naming/check');
const {buildResult} = require('../../src/reporting/naming-contract');
const check = (text, options) => checkNamingText(text, options);
const findings = result => result.diagnostics.map(d => `${d.module}.${d.name}:${d.rule}`);

test('真实 CST：普通端口、参数及多变量声明逐项检查，注释/字符串/实例映射不算声明', () => {
    const result = check(`module sample #(parameter WIDTH=8, P_DEPTH=2, parameter type T=int)(
 input logic clk, i_data,
 output logic result
);
// input wrong_comment; wire wrong_comment_wire;
localparam string P_TEXT="input wrong_string;";
localparam P_OK=1, BAD=2;
wire wrong_net=clk, w_ok;
reg wrong_reg, r_ok;
always_comb result=i_data;
child child_U0(.bad_port(w_ok));
endmodule`);
    assert.deepEqual(findings(result), [
        'sample.WIDTH:parameter-prefix', 'sample.T:parameter-prefix',
        'sample.clk:port-prefix', 'sample.result:port-prefix', 'sample.BAD:parameter-prefix',
        'sample.wrong_net:net-prefix', 'sample.wrong_reg:variable-prefix'
    ]);
    assert.deepEqual(result.skipped, []);
    const clk = result.diagnostics.find(d => d.name === 'clk');
    assert.equal(clk.line, 2);
    assert.equal(clk.column, 14);
    assert.equal(clk.suggestion, 'i_clk');
    assert.ok(result.diagnostics.every(d => d.severity === 'error'));
});

test('过程与连续驱动分类，组合reg仍使用r_，无驱动/混合logic明确跳过', () => {
    const result = check(`module drive(input i_clk, input [7:0] i_data);
reg combo;
logic comb, seq, net, unknown, mixed;
logic [7:0] r_slots_array [2];
logic index;
always_comb begin combo=i_data[0]; comb=i_data[0]; end
always_ff @(posedge i_clk) seq<=i_data[0];
assign net=i_data[0];
assign mixed=i_data[1];
always_comb mixed=i_data[0];
always_ff @(posedge i_clk) r_slots_array[index]<=i_data;
endmodule`);
    assert.deepEqual(findings(result), ['drive.combo:variable-prefix', 'drive.comb:variable-prefix',
        'drive.seq:variable-prefix', 'drive.net:net-prefix']);
    assert.deepEqual(result.skipped.map(s => s.name), ['unknown', 'mixed', 'index']);
    // The index reference is a read, so it must not acquire an assignment driver.
    assert.ok(result.skipped.every(s => /驱动/.test(s.reason)));
});

test('packed与unpacked区别：端口、参数和每个内部变量分别判断数组', () => {
    const result = check(`module arrays(input [3:0][7:0] i_packed, input i_items [2]);
parameter logic [3:0] P_VALUES [2]='{0,1};
wire [7:0] w_a [2], w_b_array [3], w_c;
reg [3:0] r_a, r_b [2];
endmodule`);
    assert.deepEqual(findings(result), ['arrays.i_items:array-suffix', 'arrays.P_VALUES:array-suffix',
        'arrays.w_a:array-suffix', 'arrays.r_b:array-suffix']);
    assert.deepEqual(result.skipped, []);
});

test('复合赋值识别过程驱动，但不作为直接端口采样提示', () => {
    const operators = ['+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<=', '>>=', '<<<=', '>>>='];
    for (const operator of operators) {
        const result = check(`module accum(input i_clk, input in_pixel);
logic [7:0] count, ri_in_pixel;
always @(posedge i_clk) begin
 count ${operator} 1;
 ri_in_pixel ${operator} in_pixel;
end
endmodule`, {exceptions: [{module: 'accum', name: 'in_pixel', reason: '固定端口合同'}]});
        assert.deepEqual(findings(result), ['accum.count:variable-prefix'], operator);
        assert.deepEqual(result.skipped, [], operator);
        assert.equal(result.checked, 3, operator);
    }
});

test('标准AXI/AXIS只接受已知字段并允许业务名，精确例外不扩散', () => {
    const rtl = `module proto(input s_axis_tdata, input s_video_axis_tvalid,
 input s_axis_video_tready, input S00_AXI_AWVALID, output m_axi_bresp,
 input s_axis_tfoo, input rst_n, input bad);
reg rs_video_axis_tdata, rm_axis_tvalid, ri_pixel, ro_pixel;
endmodule
module other(input rst_n); endmodule`;
    const exceptions = [{module: 'proto', name: 'rst_n', reason: '用户明确低有效接口合同'}];
    const result = check(rtl, {exceptions});
    assert.deepEqual(findings(result), ['proto.s_axis_tfoo:port-prefix', 'proto.bad:port-prefix', 'other.rst_n:port-prefix']);
    assert.equal(result.exceptionsUsed.length, 1);
    assert.equal(result.exceptionsUsed[0].reason, exceptions[0].reason);
    assert.deepEqual(result.skipped, []);
    for (const entries of [[{module: '*', name: 'rst_n', reason: 'x'}],
        [{module: 'proto', name: 's_axis_.*', reason: 'x'}], [{module: 'proto', name: 'rst_n', reason: ''}],
        [...exceptions, ...exceptions]]) assert.throws(() => check(rtl, {exceptions: entries}), /exception/);
});

test('精确例外拒绝未知字段，避免CLI JSON拼写错误静默放行', () => {
    assert.throws(() => check('module m(input bad); endmodule', {exceptions: [
        {module: 'm', name: 'bad', reason: '固定合同', scope: 'not-supported'}
    ]}), /unknown fields/);
});

test('DDR APP已知原生端口在控制器与调用方方向均免普通前缀，支持非ANSI声明', () => {
    const names = ['app_addr', 'app_cmd', 'app_en', 'app_rdy', 'app_wdf_data',
        'app_wdf_wren', 'app_wdf_end', 'app_wdf_mask', 'app_wdf_rdy',
        'app_rd_data', 'app_rd_data_valid', 'app_rd_data_end', 'init_calib_complete'];
    const rtl = ['input', 'output'].map((direction, i) =>
        `module native_${i}(${names.map(name => `${direction} ${name}`).join(',')}); endmodule`).join('\n') +
        '\nmodule legacy(app_addr, app_rdy); output [27:0] app_addr; input app_rdy; endmodule';
    const result = check(rtl);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.checked, names.length * 2 + 2);
});

test('DDR豁免不扩散到相似名字、通用calib_done、大小写别名、内部声明或数组后缀', () => {
    const result = check(`module boundaries (
 input calib_done, input app_ready, input app_debug, input app_addr_shadow,
 input channel_app_addr, input APP_ADDR, input init_calib_complete_extra,
 input app_rd_data [0:1]);
wire app_addr;
reg app_wdf_data;
localparam app_cmd=0;
endmodule`);
    assert.deepEqual(findings(result), [
        'boundaries.calib_done:port-prefix', 'boundaries.app_ready:port-prefix',
        'boundaries.app_debug:port-prefix', 'boundaries.app_addr_shadow:port-prefix',
        'boundaries.channel_app_addr:port-prefix', 'boundaries.APP_ADDR:port-prefix',
        'boundaries.init_calib_complete_extra:port-prefix', 'boundaries.app_rd_data:array-suffix',
        'boundaries.app_addr:net-prefix', 'boundaries.app_wdf_data:variable-prefix',
        'boundaries.app_cmd:parameter-prefix'
    ]);
});

test('专用calib_done继续使用精确模块例外，不能豁免别的模块', () => {
    const result = check('module vendor_adapter(input calib_done); endmodule\nmodule sensor(input calib_done); endmodule',
        {exceptions: [{module: 'vendor_adapter', name: 'calib_done', reason: '合成夹具指定的固定外部端口'}]});
    assert.deepEqual(findings(result), ['sensor.calib_done:port-prefix']);
    assert.equal(result.exceptionsUsed.length, 1);
});

test('ANSI继承方向及nonANSI重声明，端口无论重声明顺序都不按内部wire检查', () => {
    const result = check(`module old(i_a,bad,o_c);
wire o_c;
input i_a,bad;
output o_c;
endmodule
module modern(input i_a, bad, output o_b, bad_out); endmodule`);
    assert.deepEqual(findings(result), ['old.bad:port-prefix', 'modern.bad:port-prefix', 'modern.bad_out:port-prefix']);
    assert.deepEqual(result.skipped, []);
});

test('接口端口不继承前项input/output，明确方向可恢复普通端口检查', () => {
    for (const prefix of ['', 'input i_clk, ', 'output o_done, ']) {
        const result = check(`module interfaces(${prefix}axi_if.slave s_axi, extra,
 input logic i_data, bad, output word_t o_value, bad_out); endmodule`);
        assert.deepEqual(findings(result), ['interfaces.bad:port-prefix', 'interfaces.bad_out:port-prefix']);
        assert.deepEqual(result.skipped.map(s => s.name), ['s_axi', 'extra']);
    }
    const ambiguous = check(`module named(input i_clk, axi_if bus, bus2,
 input word_t i_word, i_next, logic i_flag, bad_flag); endmodule`);
    assert.deepEqual(findings(ambiguous), ['named.bad_flag:port-prefix']);
    assert.deepEqual(ambiguous.skipped.map(s => s.name), ['bus', 'bus2']);
    const ranged = check('module lines(input i_clk,\n axi_if.slave s_axi,\n input bad); endmodule',
        {startLine: 2, endLine: 2});
    assert.deepEqual(ranged.diagnostics, []);
    assert.deepEqual(ranged.skipped.map(s => s.name), ['s_axi']);
    assert.equal(ranged.checked, 0);
});

test('函数/task局部、循环变量不套业务规则，局部遮蔽不污染模块驱动', () => {
    const result = check(`module locals(input i_a);
logic w_x;
assign w_x=i_a;
function automatic f; input w_x; begin w_x=0; f=w_x; end endfunction
task automatic t; input w_x; begin w_x=0; end endtask
function logic f2(input logic w_x); logic temp; temp=w_x; f2=temp; endfunction
always_comb begin
 logic w_x;
 for(int index=0;index<2;index++) begin w_x=index; end
end
genvar g;
for(genvar h=0;h<2;h++) begin: channels
 logic w_net; assign w_net=i_a;
end
endmodule`);
    assert.deepEqual(result.diagnostics, []);
    assert.deepEqual(result.skipped, []);
    assert.equal(result.checked, 3);
});

test('同名generate局部分开解析，不把其它分支的驱动混合', () => {
    const result = check(`module scopes(input i_clk);
if(1) begin: a
 logic local_data; assign local_data=i_clk;
end
if(1) begin: b
 logic local_data; always_ff @(posedge i_clk) local_data<=1'b1;
end
endmodule`);
    assert.deepEqual(findings(result), ['scopes.local_data:net-prefix', 'scopes.local_data:variable-prefix']);
    assert.deepEqual(result.skipped, []);
});

test('重复方向仅提示可证明的直接端口关系，保留in_range业务词和复杂表达式', () => {
    const result = check(`module names(input i_clk, input in_pixel, input i_in_range, output out_pixel);
reg ri_in_pixel, ri_in_range, ri_in_complex, ro_out_pixel;
always @(posedge i_clk) begin
 ri_in_pixel<=in_pixel;
 ri_in_range<=i_in_range;
 ri_in_complex<=in_pixel & i_in_range;
 ro_out_pixel<=ri_in_pixel;
end
assign out_pixel=ro_out_pixel;
endmodule`, {exceptions: [
        {module: 'names', name: 'in_pixel', reason: '固定输入'},
        {module: 'names', name: 'out_pixel', reason: '固定输出'}
    ]});
    assert.deepEqual(result.diagnostics.map(d => [d.name, d.rule, d.severity, d.suggestion]), [
        ['ri_in_pixel', 'redundant-direction', 'warning', 'ri_pixel'],
        ['ro_out_pixel', 'redundant-direction', 'warning', 'ro_pixel']
    ]);
});

test('unsupported类型、inout、宏、escaped及非module明确报告；不伪造全覆盖', () => {
    const result = check('interface bus; logic field; endinterface\n' +
        'module partial(inout pin, input wire \\bad.name );\n' +
        'typedef logic word_t; word_t value; wire \\foo/bar ;\n' +
        '`MAKE_REG(custom)\nendmodule');
    assert.equal(result.diagnostics.length, 0);
    assert.ok(result.skipped.some(s => /module/.test(s.reason)));
    assert.ok(result.skipped.some(s => s.name === 'pin'));
    assert.ok(result.skipped.some(s => s.name === 'value'));
    assert.equal(result.skipped.filter(s => /escaped/.test(s.reason)).length, 2);
    assert.ok(result.skipped.some(s => /宏/.test(s.reason)));
});

test('真实CST的include在文件顶层和模块内均标明未展开，不伪报clean', () => {
    const result = check('`include "defs.vh"\nmodule m;\n`include "body.vh"\nendmodule\n');
    assert.deepEqual(result.diagnostics, []);
    assert.equal(result.checked, 0);
    assert.deepEqual(result.skipped.map(s => [s.module, s.line]), [['<file>', 1], ['m', 3]]);
    assert.ok(result.skipped.every(s => /`include 未展开/.test(s.reason)));
});

test('独立头文件的模块外声明标明缺少上下文，文件内正常模块继续检查', () => {
    const result = check('parameter WIDTH=8;\nwire data;\nlogic state;\ntypedef logic word_t;\n' +
        '`MAKE_REG(custom)\nmodule m(input bad); endmodule\n');
    assert.deepEqual(findings(result), ['m.bad:port-prefix']);
    assert.equal(result.checked, 1);
    assert.deepEqual(result.skipped.map(s => [s.module, s.line]),
        [['<file>', 1], ['<file>', 2], ['<file>', 3], ['<file>', 4], ['<file>', 5]]);
    assert.ok(result.skipped.slice(0, 4).every(s => /缺少 module 上下文/.test(s.reason)));
    assert.match(result.skipped[4].reason, /宏未展开/);
    const range = check('parameter WIDTH=8;\nmodule m(input i_data); endmodule\n', {startLine: 2, endLine: 2});
    assert.deepEqual(range.skipped, []);
    assert.equal(range.checked, 1);
});

test('行范围仅筛报告：完整分析范围外的驱动，中文列号和CRLF/BOM稳定', () => {
    const text = '\uFEFFmodule m(input i_clk);\r\n/*中文*/ logic bad;\r\nalways_comb bad=i_clk;\r\nendmodule\r\n';
    const result = check(text, {startLine: 2, endLine: 2});
    assert.deepEqual(findings(result), ['m.bad:variable-prefix']);
    assert.equal(result.diagnostics[0].line, 2);
    assert.equal(result.diagnostics[0].column, 14);
    assert.equal(result.checked, 1);
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(check(text, {startLine: 3, endLine: 3}).diagnostics, []);
    for (const range of [{startLine: 0}, {startLine: 3, endLine: 2}, {endLine: 9}, {startLine: 1.5}]) {
        assert.throws(() => check(text, range), /range/);
    }
});

test('文件检查严格UTF-8/扩展/项目范围，成功失败均逐字节只读', t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-naming-'));
    t.after(() => removeOwnedDirectory(dir, os.tmpdir(), {prefix: 'otter-naming-'}));
    const project = path.join(dir, 'project'); fs.mkdirSync(project);
    const file = path.join(project, 'test.sv');
    const bytes = Buffer.from('\uFEFFmodule m(input bad);\r\nendmodule\n');
    fs.writeFileSync(file, bytes);
    const before = fs.statSync(file);
    const result = checkNamingFile(file, {projectRoot: project});
    assert.equal(result.absolutePath, file);
    assert.equal(result.diagnostics.length, 1);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.equal(fs.statSync(file).mtimeMs, before.mtimeMs);
    const outside = path.join(dir, 'outside.sv'); fs.writeFileSync(outside, bytes);
    assert.throws(() => checkNamingFile(outside, {projectRoot: project}), /inside/);
    const invalid = path.join(project, 'invalid.sv'); fs.writeFileSync(invalid, Buffer.from([0xff, 0xfe]));
    assert.throws(() => checkNamingFile(invalid), /encoding|encoded/i);
    assert.deepEqual(fs.readFileSync(invalid), Buffer.from([0xff, 0xfe]));
    assert.throws(() => checkNamingFile(path.join(project, 'text.txt')), /supported/);
    fs.writeFileSync(file, 'module broken(input ;');
    assert.throws(() => checkNamingFile(file), error => /Verible 解析失败（只读检查）/.test(error.message) && !/写入/.test(error.message));
    assert.equal(fs.readFileSync(file, 'utf8'), 'module broken(input ;');
    assert.throws(() => checkNamingFile(outside, {parserPath: path.join(dir, 'missing-parser')}), error => /解析失败（只读检查）/.test(error.message) && !/写入/.test(error.message));
    assert.deepEqual(fs.readFileSync(outside), bytes);
});

test('video-timing-port-order 与 ram-port-bundle：视频时序顺序与 6 信号 RAM 端口组告警且不阻断', () => {
    const timingBad = check(`module video_crop(
    input logic i_clk,
    input logic i_vs,
    input logic i_hs,
    input logic i_de,
    output logic o_hs,
    output logic o_vs,
    output logic o_de
);
endmodule`);
    const timingReport = buildResult(timingBad);
    assert.equal(timingReport.ok, true);
    assert.equal(timingReport.status, 'warnings');
    const orderWarnings = timingBad.diagnostics.filter(d => d.rule === 'video-timing-port-order');
    assert.equal(orderWarnings.length, 1);
    assert.equal(orderWarnings[0].severity, 'warning');
    assert.equal(orderWarnings[0].name, 'i_hs');
    assert.match(orderWarnings[0].suggestion, /i_hs, i_vs, i_de/);

    const timingOk = check(`module video_pass(
    input logic i_hs,
    input logic i_vs,
    input logic i_de,
    output logic o_hs,
    output logic o_vs,
    output logic o_de
);
endmodule`);
    assert.deepEqual(timingOk.diagnostics, []);

    const ramMissing = check(`module stat_mem(
    input logic i_stat_ram_clk,
    input logic i_stat_ram_en,
    input logic [7:0] i_stat_ram_addr,
    output logic [15:0] o_stat_ram_rdata
);
endmodule`);
    const ramReport = buildResult(ramMissing);
    assert.equal(ramReport.ok, true);
    assert.equal(ramReport.status, 'warnings');
    const ramWarnings = ramMissing.diagnostics.filter(d => d.rule === 'ram-port-bundle');
    assert.equal(ramWarnings.length, 1);
    assert.equal(ramWarnings[0].severity, 'warning');
    assert.match(ramWarnings[0].message, /i_stat_ram_we/);
    assert.match(ramWarnings[0].message, /i_stat_ram_wdata/);

    const ramFullAndMaster = check(`module ram_hub(
    input logic i_lut_ram_clk,
    input logic i_lut_ram_en,
    input logic i_lut_ram_we,
    input logic [7:0] i_lut_ram_addr,
    input logic [15:0] i_lut_ram_wdata,
    output logic [15:0] o_lut_ram_rdata,
    output logic o_ram_clk,
    output logic o_ram_en
);
endmodule`);
    assert.deepEqual(ramFullAndMaster.diagnostics, []);
});

test('instance-name-style：u_xx 例化名告警建议 xx_U0，xx_U0 保持干净且不阻断', () => {
    const legacyInst = check(`module top_wrap(
    input logic i_clk,
    output logic o_dout
);
    fifo_sync u_fifo(.i_clk(i_clk), .o_dout(o_dout));
    sub_core sub_core_U0(.i_clk(i_clk));
endmodule`);
    const report = buildResult(legacyInst);
    assert.equal(report.ok, true);
    assert.equal(report.status, 'warnings');
    const instWarns = legacyInst.diagnostics.filter(d => d.rule === 'instance-name-style');
    assert.equal(instWarns.length, 1);
    assert.equal(instWarns[0].severity, 'warning');
    assert.equal(instWarns[0].name, 'u_fifo');
    assert.equal(instWarns[0].suggestion, 'fifo_sync_U0');
    assert.match(instWarns[0].message, /rule04 §7/);

    const exempted = check(`module top_wrap(
    input logic i_clk,
    output logic o_dout
);
    fifo_sync u_fifo(.i_clk(i_clk), .o_dout(o_dout));
endmodule`, {exceptions: [{module: 'top_wrap', name: 'u_fifo', reason: '第三方封装实例名保留'}]});
    assert.deepEqual(exempted.diagnostics, []);
    assert.equal(exempted.exceptionsUsed.length, 1);
});

test('instance-name-style 提取模块类型名而非 #(...) 内末个参数宏', () => {
    const result = check(`module param_inst(input i_clk, input [7:0] i_a, output [7:0] o_b);
    localparam P_DW = 8;
    localparam P_MACRO = 4;
    user_math_shift #(.P_DATA_DW(P_DW), .P_SHIFT_LATENCY(P_MACRO)) u_align (.i_clk(i_clk), .i_a(i_a), .o_b(o_b));
    my_pkg::sub_core #(.P_W(P_MACRO)) u_sub (.i_clk(i_clk));
endmodule`);
    assert.deepEqual(
        result.diagnostics.map(d => [d.name, d.rule, d.suggestion]),
        [
            ['u_align', 'instance-name-style', 'user_math_shift_U0'],
            ['u_sub', 'instance-name-style', 'sub_core_U0'],
        ]
    );
});

test('LHS 递归采集覆盖拼接、位切片、结构体成员与具名 generate 块路径', () => {
    const result = check(`module lhs_cov(input i_clk, input [7:0] i_d);
    logic r_a, r_b, bad_c;
    logic [7:0] r_x;
    logic idx;
    struct packed { logic f; } r_s, bad_s;
    if (1) begin : g_meta
        logic ro_meta;
        logic bad_meta;
    end
    always_ff @(posedge i_clk) begin
        {r_a, r_b, bad_c[3:0]} <= i_d[5:0];
        r_x[idx] <= i_d[0];
        r_s.f <= i_d[0];
        g_meta.ro_meta <= i_d[0];
        g_meta.bad_meta <= i_d[1];
    end
    assign bad_s.f = i_d[0];
    dut_inst dut_inst_U0();
    always_ff @(posedge i_clk) dut_inst_U0.sig <= i_d[0];
endmodule`);
    assert.deepEqual(
        findings(result),
        ['lhs_cov.bad_c:variable-prefix', 'lhs_cov.bad_s:net-prefix', 'lhs_cov.bad_meta:variable-prefix']
    );
    assert.deepEqual(result.skipped.map(s => s.name), ['idx']);
});

test('package 检查 parameter/localparam，独立 .svh 检查顶层 localparam 且函数局部不产生噪音 skip', () => {
    const pkg = check(`package timing_pkg;
    parameter P_OK = 1;
    parameter BAD_P = 2;
    localparam integer BAD_LP = 3;
    function automatic int helper(input int a);
        int tmp;
        tmp = a + 1;
        return tmp;
    endfunction
endpackage`);
    assert.equal(pkg.checked, 3);
    assert.deepEqual(findings(pkg), ['timing_pkg.BAD_P:parameter-prefix', 'timing_pkg.BAD_LP:parameter-prefix']);
    assert.deepEqual(pkg.skipped, []);

    const svh = check(`localparam integer P_OK = 1;
localparam BAD_LP = 2;
parameter BARE_P = 3;
function automatic logic [7:0] fn(input logic [7:0] v);
    logic [7:0] tmp;
    tmp = v;
    return tmp;
endfunction`);
    assert.equal(svh.checked, 2);
    assert.deepEqual(findings(svh), ['<file>.BAD_LP:parameter-prefix']);
    assert.equal(svh.skipped.length, 1);
    assert.equal(svh.skipped[0].line, 3);
});

test('SV 整型变量 integer/int/longint/shortint/byte 纳入命名检查，循环变量保持豁免', () => {
    const result = check(`module ints(input i_clk);
    integer r_cnt = 0;
    int bad_cnt = 0;
    longint r_cycles = 0;
    shortint bad_short = 0;
    byte r_flag = 0;
    always_ff @(posedge i_clk) begin : blk
        integer local_idx;
        for (int i = 0; i < 2; i++) local_idx = i;
        r_cnt <= r_cnt + 1;
    end
endmodule`);
    assert.equal(result.checked, 6);
    assert.deepEqual(findings(result), ['ints.bad_cnt:variable-prefix', 'ints.bad_short:variable-prefix']);
    assert.deepEqual(result.skipped, []);
});

test('ram-port-bundle 兼容 i_clk_<stem>_ram 与单向写/读 RAM 口，port-prefix 豁免标准 ready/valid 与 XPM FIFO', () => {
    const ramOk = check(`module ram_variants(
    input logic i_clk_dh_ram,
    input logic i_cfg_dh_ram_en,
    input logic i_cfg_dh_ram_we,
    input logic [10:0] i_cfg_dh_ram_addr,
    input logic [16:0] i_cfg_dh_ram_wdata,
    output logic [16:0] o_cfg_dh_ram_rdata,
    input logic i_clk_luma_ram,
    input logic i_cfg_luma_ram_en,
    input logic i_cfg_luma_ram_we,
    input logic [10:0] i_cfg_luma_ram_addr,
    input logic [15:0] i_cfg_luma_ram_wdata,
    input logic i_clk_rd_ram,
    input logic i_rd_ram_en,
    input logic [7:0] i_rd_ram_addr,
    output logic [7:0] o_rd_ram_rdata
);
endmodule`);
    assert.deepEqual(ramOk.diagnostics, []);

    const rvAndFifo = check(`module reg_slice(
    input logic i_clk,
    input logic i_rst,
    input logic s_valid,
    output logic s_ready,
    input logic [31:0] s_payload,
    output logic m_valid,
    input logic m_ready,
    output logic [31:0] m_payload
);
endmodule
module fifo_wrap(
    input logic clk,
    input logic srst,
    input logic [31:0] din,
    input logic wr_en,
    output logic full,
    output logic [4:0] wr_data_count,
    output logic wr_rst_busy,
    input logic rd_en,
    output logic [31:0] dout,
    output logic data_valid,
    output logic empty,
    output logic [4:0] rd_data_count,
    output logic rd_rst_busy
);
endmodule
module plain_mod(input logic clk, output logic bad);
endmodule`);
    assert.deepEqual(findings(rvAndFifo), ['plain_mod.clk:port-prefix', 'plain_mod.bad:port-prefix']);
});
