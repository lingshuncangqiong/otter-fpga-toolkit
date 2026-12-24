'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const formatter = require('../../src/core/formatter');
const {parse, tokenSignature} = require('../../src/core/formatter/cst-layout');

function fmt(text, tabSize = 4) {
    const lines = text.split(/\r?\n/);
    return formatter.formatLineRange(lines, tabSize, 0, lines.length - 1);
}

const fixture = name => fs.readFileSync(path.join(__dirname, '../fixtures/formatter', name), 'utf8').replace(/\r\n/g, '\n');

test('手调参考：跨例化左右括号成列，长连接单独延伸，末端注释对齐', () => {
    const source = fixture('instance-columns.sv');
    const expected = fixture('instance-columns.expected.sv');
    const result = fmt(source);
    assert.equal(result.lines.join('\n'), expected);
    assert.deepEqual(fmt(expected).lines, result.lines);
    assert.deepEqual(tokenSignature(parse(Buffer.from(expected))), tokenSignature(parse(Buffer.from(source))));

    const lines = source.split('\n');
    const selected = lines.findIndex(line => line.includes('.O('));
    const partial = formatter.formatLineRange(lines, 4, selected, selected);
    assert.equal(partial.lines[selected], result.lines[selected]);
    assert.deepEqual(partial.lines.filter((_, i) => i !== selected), lines.filter((_, i) => i !== selected));
});

test('极长端口名和连接不撑宽普通例化，长行保留 token 与原折行', () => {
    const base = `module demo;\nunit a (\n    .i_clk(clk),\n    .o_payload(data)\n);\n`;
    const longName = 'i_very_long_configuration_signal_name_for_debug';
    const longValue = 'w_very_long_payload_signal_name_for_debug';
    const short = fmt(base + 'endmodule\n').lines;
    const source = base + `\nunit b (\n    .${longName}(clk),\n    .i_payload(${longValue}),\n    .i_text("keep  spaces, () // inside string")\n);\nendmodule\n`;
    const result = fmt(source);
    assert.deepEqual(result.lines.slice(1, 5), short.slice(1, 5));
    const extended = result.lines.find(line => line.includes('.' + longName));
    assert.equal(extended.indexOf('(') % 4, 0);
    assert.ok(extended.indexOf('(') > short[2].indexOf('('));
    assert.match(result.lines.find(line => line.includes('.i_payload')), new RegExp(longValue + ' \\),$'));
    assert.ok(result.lines.some(line => line.includes('"keep  spaces, () // inside string"')));
    assert.equal(result.lines.length, source.split('\n').length);
    assert.deepEqual(fmt(result.lines.join('\n')).lines, result.lines);
});

test('多行长拼接保留注释和行数，尾项独立延伸，不撑宽短连接', () => {
    const source = `module demo;
unit u0 (
    .i_clk(clk),// 时钟
    .o_payload(data),
    .i_words({first,// 首项
               combine(data, other),// 中间项
               w_very_long_payload_signal_name_for_debug}),// 尾项
    .o_unused() // 未连接
);
endmodule
`;
    const result = fmt(source);
    const ordinary = result.lines[2];
    assert.equal(result.lines[3].lastIndexOf(')'), ordinary.lastIndexOf(')'));
    assert.equal(result.lines[7].lastIndexOf(')'), ordinary.lastIndexOf(')'));
    assert.equal(result.lines[7].indexOf('//'), ordinary.indexOf('//'));
    assert.ok(result.lines[6].lastIndexOf(')') > ordinary.lastIndexOf(')'));
    assert.equal(result.lines[5].indexOf(','), result.lines[4].indexOf('{'));
    assert.equal(result.lines[6].indexOf(','), result.lines[4].indexOf('{'));
    assert.equal(result.lines.length, source.split('\n').length);
    const comments = lines => lines.map(line => line.match(/\/\/.*$/)?.[0]).filter(Boolean);
    assert.deepEqual(comments(result.lines), comments(source.split('\n')));
    assert.deepEqual(fmt(result.lines.join('\n')).lines, result.lines);
});

test('分区、其它代码、预处理边界隔开例化列宽；普通注释与空行保持联动', () => {
    const short = 'unit u0 (\n    .a(a)\n);';
    const wide = 'unit u1 (\n    .i_cfg_frame_write_offset_bytes(w_frame_write_offset_bytes)\n);';
    for (const separator of ['// 普通说明', '//---------------- 分区', 'assign marker = 1\'b0;', '`ifdef FEATURE']) {
        const source = `module demo;\n${short}\n\n${separator}\n${wide}\n${separator.startsWith('`') ? '`endif\n' : ''}endmodule\n`;
        const result = fmt(source);
        const first = result.lines.find(line => line.includes('.a '));
        const second = result.lines.find(line => line.includes('.i_cfg_frame_write_offset_bytes '));
        if (separator === '// 普通说明') {
            assert.equal(first.indexOf('('), second.indexOf('('));
            assert.equal(first.lastIndexOf(')'), second.lastIndexOf(')'));
        } else {
            assert.ok(first.indexOf('(') < second.indexOf('('));
            assert.ok(first.lastIndexOf(')') < second.lastIndexOf(')'));
        }
        assert.deepEqual(fmt(result.lines.join('\n')).lines, result.lines);
    }
});

test('常规字段边界与不同 tabSize：超长字段不加入公共列宽', () => {
    const regular = 'x'.repeat(30), overflow = 'y'.repeat(31);
    const source = `module demo;\nunit u0 (\n    .${regular}(${regular}),\n    .${overflow}(${overflow}),\n    .a(a)\n);\nendmodule\n`;
    for (const tabSize of [2, 4, 8]) {
        const result = fmt(source, tabSize);
        assert.equal(result.lines[2].indexOf('('), result.lines[4].indexOf('('));
        assert.equal(result.lines[2].lastIndexOf(')'), result.lines[4].lastIndexOf(')'));
        assert.ok(result.lines[3].indexOf('(') >= result.lines[2].indexOf('('));
        assert.equal(result.lines[3].indexOf('(') % tabSize, 0);
        assert.match(result.lines[3], new RegExp(overflow + ' \\),$'));
        assert.deepEqual(fmt(result.lines.join('\n'), tabSize).lines, result.lines);
    }
});

test('长连接中的函数实参和字符串逗号不被误认为端口尾逗号', () => {
    const source = `module demo;
unit u0 (
    .i_clk(clk),
    .o_payload(combine(sample(data), w_very_long_payload_signal_name_for_debug)) // 末项函数
);
unit #(
    .P_TEXT("keep ), inside string") // 末项字符串
) u1 (
    .i_clk(clk)
);
endmodule
`;
    const result = fmt(source);
    assert.match(result.lines[3], /debug\) \) \/\/ 末项函数$/);
    assert.match(result.lines[6], /"keep \), inside string"\s+\) \/\/ 末项字符串$/);
    assert.deepEqual(fmt(result.lines.join('\n')).lines, result.lines);
});

const SAMPLE = `module demo;
user_cdc_cfg_bundle #(
    .P_CFG_DW (P_CFG_DW),
    .P_SRC_SYNC_FF (4),
    .P_RESET_VALUE ({P_CFG_DW{1'b0}})
) user_cdc_cfg_bundle_U0 (
    .i_src_clk (i_clk_soc),
    .i_src_update_pulse (1'b1),
    .i_src_cfg ({i_cfg_sync_mode,
                          i_cfg_exp_knee_time,
                          i_cfg_exp_time,
                          i_cfg_video_delay}            ),
    .o_src_busy (               ),
    .i_dest_clk (i_clk_video),
    .o_dest_update_pulse (               )
);
endmodule
`;

test('同一例化参数和端口共用括号列，空连接垫齐，拼接逗号与 { 对齐', () => {
    const result = fmt(SAMPLE);
    const named = result.lines.filter(line => /^\s+\.[A-Za-z_]/.test(line) && line.includes('('));
    const closed = named.filter(line => line.includes(')'));
    assert.equal(new Set(named.map(line => line.indexOf('('))).size, 1);
    assert.equal(new Set(closed.map(line => line.lastIndexOf(')'))).size, 1);
    assert.equal(named[0].indexOf('(') % 4, 0);

    const emptyBusy = result.lines.find(line => line.includes('.o_src_busy'));
    const emptyPulse = result.lines.find(line => line.includes('.o_dest_update_pulse'));
    assert.match(emptyBusy, /\.o_src_busy\s+\(\s+\),/);
    assert.match(emptyPulse, /\.o_dest_update_pulse\s+\(\s+\)/);
    assert.equal(emptyBusy.lastIndexOf(')'), named[0].lastIndexOf(')'));
    assert.doesNotMatch(emptyBusy, /\(\),/);

    const firstConn = result.lines.find(line => line.includes('i_cfg_sync_mode'));
    const continued = result.lines.find(line => line.includes('i_cfg_exp_knee_time'));
    const lastConn = result.lines.find(line => line.includes('i_cfg_video_delay'));
    const braceCol = firstConn.indexOf('{');
    assert.ok(braceCol > 0);
    assert.equal(firstConn.indexOf('{'), firstConn.indexOf('(') + 1);
    assert.equal(continued.indexOf(','), braceCol);
    assert.equal(lastConn.indexOf(','), braceCol);
    assert.match(lastConn, /i_cfg_video_delay\}\s+\),$/);
    assert.equal(lastConn.lastIndexOf(')'), named[0].lastIndexOf(')'));

    assert.deepEqual(fmt(result.lines.join('\n')).lines, result.lines);
    assert.deepEqual(
        tokenSignature(parse(Buffer.from(result.lines.join('\n')))),
        tokenSignature(parse(Buffer.from(SAMPLE)))
    );
});

test('例化参数映射与端口映射分组后 ( 仍落在 tab 列上', () => {
    const result = fmt(SAMPLE, 4);
    const params = result.lines.filter(line => /^\s+\.P_/.test(line));
    const ports = result.lines.filter(line => /^\s+\.[io]_/.test(line) && line.includes('('));
    assert.equal(params[0].indexOf('('), ports[0].indexOf('('));
    assert.equal(params[0].indexOf('(') % 4, 0);
});

test('同缩进相邻例化共用括号列，短名字跟着最长端口对齐', () => {
    const source = `module demo;
user_cdc_cfg_bundle #(
    .P_RESET_VALUE ({P_CFG_DW{1'b0}})
) user_cdc_cfg_bundle_U0 (
    .o_dest_update_pulse (               )
);

user_cdc_bit_sync #(
    .P_DEST_SYNC_FF (3)
) user_cdc_bit_sync_U0 (
    .i_src_bit (i_ext_frame_sync)
);
endmodule
`;
    const result = fmt(source);
    const named = result.lines.filter(line => /^\s+\.[A-Za-z_]/.test(line) && line.includes('('));
    const closed = named.filter(line => line.includes(')'));
    assert.equal(new Set(named.map(line => line.indexOf('('))).size, 1);
    assert.equal(new Set(closed.map(line => line.lastIndexOf(')'))).size, 1);
    assert.equal(
        result.lines.find(line => line.includes('.o_dest_update_pulse')).indexOf('('),
        result.lines.find(line => line.includes('.P_DEST_SYNC_FF')).indexOf('(')
    );
    assert.deepEqual(fmt(result.lines.join('\n')).lines, result.lines);
    assert.deepEqual(
        tokenSignature(parse(Buffer.from(result.lines.join('\n')))),
        tokenSignature(parse(Buffer.from(source)))
    );
});

test('跳过跨行 `define 续行宏体内的 .port(sig)，保持 PP_define_body token 原样', () => {
    const {parseLine} = require('../../src/core/formatter/interface-renderer');
    assert.equal(parseLine('    .i_clk (r_clk), \\', 4), null);
    assert.equal(parseLine('`define FOO .a(b)', 4), null);
    assert.equal(parseLine('(* mark_debug = "true" *) input logic dbg', 4), null);

    const source = `module tb_macro;
sub_u0 #(
    .P_WIDTH(8)
) u_real_before (
    .i_clk(r_clk),
    .o_done(w_done)
);

\`define CASE_INST(ID, CHANNELS) \\
tb_case #( \\
    .P_CHANNEL_NUM (CHANNELS), \\
    .P_CASE_ID (ID) \\
) case_\`\`ID\`\`_U0 ( \\
    .i_clk (r_clk), \\
    .o_fail_count (w_fail[ID]) \\
)

\`ifdef INACTIVE_MACRO_GUARD
\`define INACTIVE_CASE(ID) \\
    .P_X (ID), \\
    .o_y (w_y)
\`endif

sub_u0 #(
    .P_WIDTH(16)
) u_real_after (
    .i_clk(r_clk),
    .o_done(w_done2)
);
endmodule
`;
    const result = fmt(source);
    const origLines = source.split('\n');
    for (let i = 8; i <= 21; i++) {
        assert.equal(result.lines[i], origLines[i], `macro line ${i + 1} must remain unchanged`);
    }
    assert.match(result.lines[2], /\.P_WIDTH\s+\(8\s+\)/);
    assert.match(result.lines[26], /\.i_clk\s+\(r_clk\s+\),/);
    assert.deepEqual(fmt(result.lines.join('\n')).lines, result.lines);
    assert.deepEqual(
        tokenSignature(parse(Buffer.from(result.lines.join('\n')))),
        tokenSignature(parse(Buffer.from(source)))
    );
});
