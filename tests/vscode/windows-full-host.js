'use strict';

const vscode = require('vscode');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const {removeOwnedDirectory} = require('../../scripts/owned-output.cjs');

async function runChecks() {
    console.log('=== [Windows Host Test] Starting real VS Code verification ===');

    // 1. Extension activation
    const extension = vscode.extensions.getExtension('Otter-xiaoxiaoxuwang.otter-fpga-toolkit');
    assert.ok(extension, 'Extension Otter-xiaoxiaoxuwang.otter-fpga-toolkit must be installed/available');
    await extension.activate();
    assert.equal(extension.packageJSON.displayName, 'Otter FPGA Toolkit - 水獭FPGA工具集');
    const commands = await vscode.commands.getCommands();
    for (const command of extension.packageJSON.contributes.commands) assert.ok(commands.includes(command.command), command.command);
    assert.ok(commands.includes('otter-fpga-toolkit.formatFile'));
    assert.ok(!commands.some(command => command.startsWith('otter-rtl-coding.')), 'only published editor command IDs are registered');
    console.log('✔ Extension activated successfully');

    // 2. WaveDrom Preview & Hover verification
    const waveSource = [
        '// ```wavedrom',
        '// {signal:[{name:"clk",wave:"p..."},{name:"valid",wave:"010."}]}',
        '// ```',
        'module wave_preview_host;',
        '  input clk;',
        '  input valid;',
        'endmodule'
    ].join('\n');
    const waveDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: waveSource});
    await vscode.window.showTextDocument(waveDoc);
    const groupsBefore = vscode.window.tabGroups.all.length;
    await vscode.commands.executeCommand('otter-fpga-toolkit.previewWaveform', waveDoc.uri.toString(), 1);

    const previewKey = Object.keys(require.cache).find(k => k.replace(/\\/g, '/').includes('features/wavedrom-webview'))
        || path.join(extension.extensionPath, 'editors/vscode/features/wavedrom-webview');
    const preview = require(previewKey);
    const timeout = Date.now() + 8000;
    while (!preview.__test.panelReady() && Date.now() < timeout) {
        await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(preview.__test.panelReady(), true, 'Webview JavaScript must finish initialization');
    assert.ok(vscode.window.tabGroups.all.length > groupsBefore, 'Default preview must open beside the source');

    const hovers = await vscode.commands.executeCommand('vscode.executeHoverProvider', waveDoc.uri, new vscode.Position(1, 3));
    const contents = hovers.flatMap(hover => hover.contents.map(item => item.value || ''));
    assert.ok(contents.some(text => text.includes('WaveDrom 时序波形') && text.includes('并排查看')), 'WaveDrom hover must provide preview hint');
    console.log('✔ WaveDrom preview & hover verified');

    // 3. Ctrl+L 全文/声明组排版 (Format declaration scope)
    const messySource = [
        'module test_align;',
        'wire clk;',
        'wire [31:0] data_bus_in;',
        'reg valid_out_flag;',
        'endmodule'
    ].join('\r\n');
    const alignDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: messySource});
    const alignEditor = await vscode.window.showTextDocument(alignDoc);
    alignEditor.selection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(3, 10));
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    const formattedText = alignDoc.getText();
    assert.ok(formattedText.includes('wire          clk'), 'wire clk must be column aligned');
    assert.ok(formattedText.includes('wire  [31:0]  data_bus_in'), 'wire [31:0] data_bus_in must be formatted');
    assert.ok(formattedText.includes('reg           valid_out_flag'), 'reg valid_out_flag must be aligned');
    console.log('✔ Ctrl+L selection/full alignment verified');

    // Structured ternary defaults share value and tail columns with their parameter table.
    const parameterSource = [
        'module parameter_preview #(',
        '    parameter integer P_PPC = 1, // pixels',
        '    parameter integer P_VI_DW = 8, // bits',
        '    parameter P_FILE = (P_VI_DW == 12) ? "modules/example/data/chroma_u12.hex" :',
        '                     ((P_VI_DW == 10) ? "modules/example/data/chroma_u10.hex" :',
        '                                                        "modules/example/data/chroma_u8.hex")',
        ') ();',
        'endmodule'
    ].join('\n');
    const parameterDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: parameterSource});
    const parameterEditor = await vscode.window.showTextDocument(parameterDoc);
    const parameterSelection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(5, 100));
    parameterEditor.selection = parameterSelection;
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    const parameterResult = parameterDoc.getText();
    assert.equal(parameterDoc.lineAt(5).text.indexOf('"'), parameterDoc.lineAt(3).text.indexOf('"'), 'final branch must share the true-branch value column');
    assert.equal(parameterDoc.lineAt(1).text.indexOf(','), parameterDoc.lineAt(5).text.lastIndexOf(')') + 2, 'table tail must include the multiline expression');
    assert.equal(parameterDoc.lineAt(1).text.indexOf(','), parameterDoc.lineAt(2).text.indexOf(','));
    assert.notEqual(parameterDoc.lineAt(5).text, parameterSource.split('\n')[5], 'staircase indentation must be corrected');
    assert.equal(parameterDoc.lineAt(6).text, ') ();', 'outside selection must be preserved');
    parameterEditor.selection = parameterSelection;
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    assert.equal(parameterDoc.getText(), parameterResult, 'parameter formatting must be idempotent');
    console.log('✔ Multiline parameter alignment from actual VSIX verified');

    const depthSource = fs.readFileSync(path.join(__dirname, '../fixtures/formatter/header-continuation.sv'), 'utf8');
    const depthDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: depthSource});
    const depthEditor = await vscode.window.showTextDocument(depthDoc);
    const depthSelection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(8, 150));
    depthEditor.selection = depthSelection;
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    const depthResult = depthDoc.getText();
    assert.match(depthDoc.lineAt(1).text, /^    parameter integer /, 'declaration prefix must retain single spaces');
    assert.match(depthDoc.lineAt(3).text, /^    parameter bit /);
    assert.match(depthDoc.lineAt(4).text, /^    localparam integer /);
    const valueColumn = depthDoc.lineAt(4).text.indexOf('P_COMPACT ?');
    assert.equal(depthDoc.lineAt(5).text.search(/\S/), valueColumn, 'continuation must align with RHS origin');
    assert.equal(depthDoc.lineAt(6).text.search(/\S/), valueColumn);
    assert.equal(depthDoc.lineAt(6).text.indexOf(','), depthDoc.lineAt(1).text.indexOf(','), 'terminal comma must align with parameter group');
    assert.equal(depthDoc.lineAt(6).text.indexOf('//'), depthDoc.lineAt(1).text.indexOf('//'), 'terminal comment must align with parameter group');
    depthEditor.selection = depthSelection;
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    assert.equal(depthDoc.getText(), depthResult);
    console.log('✔ RHS origin, final comma and comment columns from actual VSIX verified');

    const typeSource = ['module type_style #(', '    parameter type P_A=int, // type',
        '    parameter integer P_B=2 // count', ')();', 'endmodule'].join('\n');
    const typeDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: typeSource});
    const typeEditor = await vscode.window.showTextDocument(typeDoc);
    typeEditor.selection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(2, 100));
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    assert.equal(typeDoc.lineAt(1).text, '    parameter type      P_A =   int ,// type');
    assert.equal(typeDoc.lineAt(2).text, '    parameter integer   P_B =   2    // count');
    console.log('✔ Single-line type parameter retains original layout');

    const tableSource = fs.readFileSync(path.join(__dirname, '../fixtures/formatter/parameter-table.sv'), 'utf8');
    const tableExpected = fs.readFileSync(path.join(__dirname, '../fixtures/formatter/parameter-table.expected.sv'), 'utf8');
    const tableDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: tableSource});
    const tableEditor = await vscode.window.showTextDocument(tableDoc);
    const tableSelection = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(tableDoc.lineCount - 1, 0));
    tableEditor.selection = tableSelection;
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    assert.equal(tableDoc.getText(), tableExpected, 'ternary table must match hand-edited reference exactly');
    tableEditor.selection = tableSelection;
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    assert.equal(tableDoc.getText(), tableExpected);
    console.log('✔ Ternary parameter table matches hand-edited reference');

    const preservedDoc = await vscode.workspace.openTextDocument({language: 'systemverilog',
        content: 'module preserved;\nwire a, b;\nendmodule'});
    const preservedEditor = await vscode.window.showTextDocument(preservedDoc);
    preservedEditor.selection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(1, 10));
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    assert.equal(preservedDoc.lineAt(1).text, 'wire a, b;');
    assert.equal(vscode.window.activeTextEditor.document, preservedDoc, 'output logging must not move editor focus');
    console.log('✔ Uncovered declarations remain intact with background output logging');

    // 4. Ctrl+L 选区排版 (Selection only modifies selected lines)
    const partialSource = [
        'module test_partial;',
        'wire a;',
        'wire [15:0] b;',
        'wire c;',
        'wire [31:0] d;',
        'endmodule'
    ].join('\n');
    const partialDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: partialSource});
    const partialEditor = await vscode.window.showTextDocument(partialDoc);
    partialEditor.selection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(2, 14));
    await vscode.commands.executeCommand('verilog-instantiate.alignCode');
    assert.equal(partialDoc.lineAt(3).text, 'wire c;', 'Line 3 outside selection must remain untouched');
    console.log('✔ Ctrl+L selection scope isolation verified');

    // 5. 文档版本保护 (Document version change during format must reject stale edits)
    const staleSource = [
        'module test_stale;',
        'wire a;',
        'wire b;',
        'endmodule'
    ].join('\n');
    const staleDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: staleSource});
    const staleEditor = await vscode.window.showTextDocument(staleDoc);
    staleEditor.selection = new vscode.Selection(new vscode.Position(1, 0), new vscode.Position(2, 0));
    const formatPromise = vscode.commands.executeCommand('verilog-instantiate.alignCode');
    await staleEditor.edit(eb => {
        eb.insert(new vscode.Position(3, 0), '// concurrent user edit\n');
    });
    await formatPromise;
    assert.ok(staleDoc.getText().includes('// concurrent user edit'), 'concurrent edit must survive formatting');
    console.log('✔ Document version protection verified');

    // 6. 例化生成 (Module instantiation)
    const instSource = [
        'module alu_core #(parameter DATA_WIDTH = 32) (',
        '  input  wire clk,',
        '  input  wire rst_n,',
        '  input  wire [DATA_WIDTH-1:0] data_in,',
        '  output reg  [DATA_WIDTH-1:0] data_out',
        ');',
        'endmodule'
    ].join('\n');
    const instDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: instSource});
    const instEditor = await vscode.window.showTextDocument(instDoc);
    const publishedConfig = vscode.workspace.getConfiguration('verilogInstantiate');
    await publishedConfig.update('tabSize', 6, vscode.ConfigurationTarget.Global);
    instEditor.selection = new vscode.Selection(new vscode.Position(0, 0), new vscode.Position(6, 9));
    await vscode.commands.executeCommand('verilog-instantiate.generateInstance');
    const instResult = instDoc.getText();
    assert.ok(instResult.includes('alu_core #('), 'Instance header with parameter must be generated');
    assert.ok(instResult.includes('.DATA_WIDTH (DATA_WIDTH )'), 'Parameter connection must be generated');
    assert.ok(instResult.includes('.clk        (clk        )'), 'Port connection must be generated');
    assert.match(instResult, /\n {6}\.DATA_WIDTH/, 'published settings namespace must control instance indentation');
    await publishedConfig.update('tabSize', undefined, vscode.ConfigurationTarget.Global);
    console.log('✔ Module instantiation verified');

    // 7. 符号定义跳转 / F12 (findDecl / DefinitionProvider)
    const defSource = [
        'module top_def;',
        '  wire [7:0] my_special_bus;',
        '  assign out = my_special_bus;',
        'endmodule'
    ].join('\n');
    const defDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: defSource});
    await vscode.window.showTextDocument(defDoc);
    const defs = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', defDoc.uri, new vscode.Position(2, 18));
    assert.ok(defs && defs.length > 0, 'Definition of my_special_bus must be found');
    assert.equal(defs[0].range.start.line, 1, 'Definition must point to declaration at line 1');
    console.log('✔ Symbol definition lookup (F12) verified');

    // 8. Inlay Hints 验证
    await vscode.commands.executeCommand('vscode.executeInlayHintProvider', defDoc.uri, new vscode.Range(0, 0, 3, 0));
    console.log('✔ Inlay Hints provider executed cleanly');

    // 9. 智能体文件格式化接口与 BOM / CRLF
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-win-test-'));
    try {
    const bomCrlfFile = path.join(tmpDir, 'bom_crlf.sv');
    const rawBomCrlf = '\uFEFFmodule bom_crlf;\r\nwire a;\r\nwire [15:0] bb;\r\nendmodule\r\n';
    fs.writeFileSync(bomCrlfFile, rawBomCrlf);
    const formatFileResult = await vscode.commands.executeCommand('otter-fpga-toolkit.formatFile', {
        file: bomCrlfFile,
        mode: 'write'
    });
    assert.equal(formatFileResult.ok, true, 'formatFile must succeed');
    assert.equal(formatFileResult.wrote, true, 'formatFile write mode must write');
    const writtenContent = fs.readFileSync(bomCrlfFile, 'utf8');
    assert.ok(writtenContent.startsWith('\uFEFF'), 'UTF-8 BOM must be preserved');
    assert.ok(writtenContent.includes('\r\n'), 'CRLF must be preserved');
    assert.ok(writtenContent.includes('wire          a'), 'Indentation and column width must be aligned');

    // 10. Multi-EDA compatibility check and optional coding rules check in real VS Code host
    const edaSource = [
        'module host_eda_check (',
        '    input  logic i_clk,',
        '    output logic o_undriven',
        ');',
        '    logic dup_sig;',
        '    logic dup_sig;',
        'endmodule'
    ].join('\n');
    const edaDoc = await vscode.workspace.openTextDocument({language: 'systemverilog', content: edaSource});
    await vscode.window.showTextDocument(edaDoc);
    const edaRes = await vscode.commands.executeCommand('otter-fpga.checkEdaCompat');
    assert.ok(edaRes && edaRes.errors >= 1, 'checkEdaCompat must catch duplicate declaration');
    assert.ok(edaRes.warnings >= 1, 'checkEdaCompat must catch undriven output port');

    const rulesRes = await vscode.commands.executeCommand('otter-fpga.checkCodingRules');
    assert.ok(rulesRes && Array.isArray(rulesRes.diagnostics), 'checkCodingRules must return diagnostics');
    for (const diag of rulesRes.diagnostics) {
        assert.doesNotMatch(diag.message, /\brule\d+\b/i, 'public diagnostics must not leak internal rule doc IDs');
    }
    console.log('✔ checkEdaCompat & sanitized checkCodingRules verified in real VS Code');
    } finally {
        removeOwnedDirectory(tmpDir, os.tmpdir(), {prefix: 'otter-win-test-'});
    }
    console.log('✔ BOM & CRLF preservation in formatFile verified');

    console.log('=== [Windows Host Test] ALL CHECKS PASSED: Real VS Code extension verified ===');
    return {extensionId: extension.id, extensionPath: extension.extensionPath};
}

exports.run = async function() {
    const resultFile = process.env.OTTER_RTL_CODING_HOST_RESULT;
    try {
        const result = await runChecks();
        if (resultFile) fs.writeFileSync(resultFile, JSON.stringify({status: 'PASS', ...result}));
    } catch (error) {
        if (resultFile) fs.writeFileSync(resultFile, JSON.stringify({status: 'FAIL', error: error.stack || error.message}));
        throw error;
    }
};
