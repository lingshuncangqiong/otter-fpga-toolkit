'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {removeOwnedDirectory} = require('../../scripts/owned-output.cjs');
const {
    collectIncludeDirsForFile,
    createIncludeResolver,
    parseCoreFile,
    parseFilelist,
    parseXprFile,
    resolveInclude
} = require('../../src/core/rtl/include-resolver.js');

function makeTempDir(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'otter-include-resolver-'));
    t.after(() => removeOwnedDirectory(dir, os.tmpdir(), {prefix: 'otter-include-resolver-'}));
    return dir;
}

function writeFiles(root, map) {
    for (const [rel, content] of Object.entries(map)) {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), {recursive: true});
        fs.writeFileSync(full, content, 'utf8');
    }
}

test('严格优先级 1>2>3>4>5：同目录、相对路径、includePaths、.core、.f/.xpr 与 basename 兜底', t => {
    const root = makeTempDir(t);
    writeFiles(root, {
        'proj/rtl/top.sv': '`include "target.svh"\n`include "../shared/rel.svh"\n`include "cfg_inc.svh"\n`include "core_dep.svh"\n`include "fl_inc.svh"\n`include "xpr_inc.svh"\n`include "fallback.svh"\n',
        'proj/rtl/target.svh': '// local wins\n',
        'proj/shared/rel.svh': '// relative ../\n',
        'user_inc/target.svh': '// should not beat local\n',
        'user_inc/cfg_inc.svh': '// from includePaths\n',
        'core_inc/cfg_inc.svh': '// should not beat includePaths\n',
        'core_inc/core_dep.svh': '// from .core\n',
        'core_inc/isp_core.core': [
            'CAPI=2:',
            'name: user:rtl:core_dep_pkg:1.0.0',
            'filesets:',
            '  rtl:',
            '    files:',
            '    - core_dep.svh: {is_include_file: true}',
            '    - cfg_inc.svh: {is_include_file: true}'
        ].join('\n'),
        'proj/proj.core': [
            'CAPI=2:',
            'name: user:rtl:proj:1.0.0',
            'filesets:',
            '  rtl:',
            '    depend:',
            '    - ^user:rtl:core_dep_pkg:1.0.0',
            '    files:',
            '    - rtl/top.sv'
        ].join('\n'),
        'sim/run.f': '+incdir+../fl_dir\n../proj/rtl/top.sv\n',
        'fl_dir/core_dep.svh': '// should not beat .core\n',
        'fl_dir/fl_inc.svh': '// from .f\n',
        'vivado/demo.xpr': [
            '<Project>',
            '  <Option Name="IncludeDirs" Val="$PPRDIR/../xpr_dir"/>',
            '</Project>'
        ].join('\n'),
        'xpr_dir/fl_inc.svh': '// from xpr\n',
        'xpr_dir/xpr_inc.svh': '// from xpr\n',
        'deep/other/fallback.svh': '// fallback basename\n'
    });

    const fromFile = path.join(root, 'proj/rtl/top.sv');
    const options = {
        workspaceRoot: root,
        includePaths: ['${workspaceFolder}/user_inc']
    };

    const r1 = resolveInclude('target.svh', fromFile, options);
    assert.equal(r1.source, 'relative');
    assert.equal(r1.filePath, path.join(root, 'proj/rtl/target.svh'));

    const rRel = resolveInclude('../shared/rel.svh', fromFile, options);
    assert.equal(rRel.source, 'relative');
    assert.equal(rRel.filePath, path.join(root, 'proj/shared/rel.svh'));

    const r2 = resolveInclude('cfg_inc.svh', fromFile, options);
    assert.equal(r2.source, 'includePaths');
    assert.equal(r2.filePath, path.join(root, 'user_inc/cfg_inc.svh'));

    // 配置了 includePaths 后仍不能关闭后续 .core / .f / .xpr / basename 自动发现
    const r3 = resolveInclude({target: 'core_dep.svh', quote: '<>'}, fromFile, options);
    assert.equal(r3.source, 'core');
    assert.equal(r3.quote, '<>');
    assert.equal(r3.filePath, path.join(root, 'core_inc/core_dep.svh'));

    const r4f = resolveInclude('fl_inc.svh', fromFile, options);
    assert.equal(r4f.source, 'filelist');
    assert.equal(r4f.filePath, path.join(root, 'fl_dir/fl_inc.svh'));

    const r4x = resolveInclude('xpr_inc.svh', fromFile, options);
    assert.equal(r4x.source, 'xpr');
    assert.equal(r4x.filePath, path.join(root, 'xpr_dir/xpr_inc.svh'));

    const r5 = resolveInclude('fallback.svh', fromFile, options);
    assert.equal(r5.source, 'basename');
    assert.equal(r5.filePath, path.join(root, 'deep/other/fallback.svh'));
});

test('includePaths 相对路径按 workspaceRoot 与当前文件目录展开', t => {
    const root = makeTempDir(t);
    writeFiles(root, {
        'mod/rtl/top.sv': '`include "from_ws_rel.svh"\n`include "from_file_rel.svh"\n',
        'ws_rel_inc/from_ws_rel.svh': '// ws rel\n',
        'mod/local_inc/from_file_rel.svh': '// file rel\n'
    });

    const fromFile = path.join(root, 'mod/rtl/top.sv');
    const options = {
        workspaceRoot: root,
        includePaths: ['ws_rel_inc', '../local_inc']
    };
    assert.equal(
        resolveInclude('from_ws_rel.svh', fromFile, options).filePath,
        path.join(root, 'ws_rel_inc/from_ws_rel.svh')
    );
    assert.equal(
        resolveInclude('from_file_rel.svh', fromFile, options).filePath,
        path.join(root, 'mod/local_inc/from_file_rel.svh')
    );
});

test('FuseSoC .core 解析支持 flow/block YAML、include_path、多跳递归 depend 与环保护', t => {
    const root = makeTempDir(t);
    writeFiles(root, {
        'a/a.core': [
            'CAPI=2:',
            'name: user:rtl:mod_a:1.0.0',
            'filesets:',
            '  rtl:',
            "    depend: ['^user:rtl:mod_b:1.0.0']",
            '    files:',
            '    - rtl/a.sv',
            'targets:',
            '  default:',
            '    filesets: [rtl]'
        ].join('\n'),
        'a/rtl/a.sv': '`include "sub/c_inc.svh"\n',
        'b/b.core': [
            'CAPI=2:',
            'name: user:rtl:mod_b:1.0.0',
            'filesets:',
            '  rtl:',
            '    depend:',
            '    - ^user:rtl:mod_c:2.0.0',
            '    - ^user:rtl:mod_a:1.0.0 # intentional cycle'
        ].join('\n'),
        'c/c.core': [
            'CAPI=2:',
            'name: user:rtl:mod_c:2.0.0',
            'filesets:',
            '  rtl:',
            '    files:',
            '    - inc/sub/c_inc.svh:',
            '        is_include_file: true',
            '        include_path: inc',
            '    file_type: systemVerilogSource'
        ].join('\n'),
        'c/inc/sub/c_inc.svh': '// nested include_path\n'
    });

    const parsedC = parseCoreFile(fs.readFileSync(path.join(root, 'c/c.core'), 'utf8'), path.join(root, 'c/c.core'));
    assert.equal(parsedC.filesets.rtl.files[0].isIncludeFile, true);
    assert.equal(parsedC.filesets.rtl.files[0].includePath, 'inc');
    assert.equal(parsedC.filesets.rtl.files[0].absIncludeDir, path.join(root, 'c/inc'));

    const res = resolveInclude('sub/c_inc.svh', path.join(root, 'a/rtl/a.sv'), {workspaceRoot: root});
    assert.equal(res.source, 'core');
    assert.equal(res.filePath, path.join(root, 'c/inc/sub/c_inc.svh'));
    assert.equal(res.includeDir, path.join(root, 'c/inc'));
});

test('兜底 basename 索引排除 .git/node_modules/99_垃圾堆/99_Trash/.runs/.gen/.deps 并按目录亲和度排序', t => {
    const root = makeTempDir(t);
    writeFiles(root, {
        'modules/isp/sub/rtl/top.sv': '`include "common_def.svh"\n',
        'modules/isp/common/inc/common_def.svh': '// close sibling\n',
        'other/far/common_def.svh': '// far copy\n',
        '99_垃圾堆/common_def.svh': '// trash\n',
        '99_Trash/common_def.svh': '// trash2\n',
        '.deps/pkg/common_def.svh': '// deps\n',
        'proj.runs/impl_1/common_def.svh': '// runs\n',
        'proj.gen/sources_1/common_def.svh': '// gen\n',
        'node_modules/pkg/common_def.svh': '// nm\n'
    });

    const fromFile = path.join(root, 'modules/isp/sub/rtl/top.sv');
    const hit = resolveInclude('common_def.svh', fromFile, {workspaceRoot: root});
    assert.equal(hit.source, 'basename');
    assert.equal(hit.filePath, path.join(root, 'modules/isp/common/inc/common_def.svh'));

    // 即使调用方传入的 filesByBasename 混入了 99_垃圾堆 和 .deps，也必须过滤掉并选出正确路径
    const injectedIndex = new Map([[
        'common_def.svh',
        [
            path.join(root, '99_垃圾堆/common_def.svh'),
            path.join(root, '.deps/pkg/common_def.svh'),
            path.join(root, 'other/far/common_def.svh'),
            path.join(root, 'modules/isp/common/inc/common_def.svh')
        ]
    ]]);
    const hitInjected = resolveInclude('common_def.svh', fromFile, {
        workspaceRoot: root,
        filesByBasename: injectedIndex
    });
    assert.equal(hitInjected.filePath, path.join(root, 'modules/isp/common/inc/common_def.svh'));
});

test('collectIncludeDirsForFile 返回去重绝对目录列表并支持缓存失效', t => {
    const root = makeTempDir(t);
    writeFiles(root, {
        'mod/rtl/top.sv': '`include "math.svh"\n`include "extra.svh"\n',
        'mod/mod.core': [
            'CAPI=2:',
            'name: user:rtl:mod:1.0.0',
            'filesets:',
            '  rtl:',
            '    depend: [^user:rtl:math:1.0.0]',
            '    files:',
            '    - rtl/top.sv'
        ].join('\n'),
        'common/math.core': [
            'CAPI=2:',
            'name: user:rtl:math:1.0.0',
            'filesets:',
            '  rtl:',
            '    files:',
            '    - rtl/math.svh: {is_include_file: true}'
        ].join('\n'),
        'common/rtl/math.svh': '// math\n',
        'extra/extra.svh': '// extra\n',
        'sim/tb.f': '+incdir+../extra\n'
    });

    const resolver = createIncludeResolver({workspaceRoot: root});
    const topFile = path.join(root, 'mod/rtl/top.sv');
    const dirs = resolver.collectIncludeDirsForFile(topFile);
    assert.deepEqual(dirs, [
        path.join(root, 'mod/rtl'),
        path.join(root, 'common/rtl'),
        path.join(root, 'extra')
    ]);

    // 增量修改 .core 并 invalidate 后立即生效
    writeFiles(root, {
        'new_inc/new_header.svh': '// new\n',
        'new_inc/new_inc.core': [
            'CAPI=2:',
            'name: user:rtl:new_inc:1.0.0',
            'filesets:',
            '  rtl:',
            '    files:',
            '    - new_header.svh: {is_include_file: true}'
        ].join('\n'),
        'mod/mod.core': [
            'CAPI=2:',
            'name: user:rtl:mod:1.0.0',
            'filesets:',
            '  rtl:',
            '    depend: [^user:rtl:math:1.0.0, ^user:rtl:new_inc:1.0.0]',
            '    files:',
            '    - rtl/top.sv'
        ].join('\n')
    });
    resolver.invalidate();
    assert.equal(
        resolver.resolveInclude('new_header.svh', topFile).filePath,
        path.join(root, 'new_inc/new_header.svh')
    );
});

test('parseFilelist 与 parseXprFile 解析多种 +incdir+、$PPRDIR 与 IsGlobalInclude', () => {
    const root = path.resolve(os.tmpdir(), 'otter-mock-parse');
    const fl = parseFilelist([
        '# comment',
        '+incdir+../inc_a+../inc_b',
        '-I "../inc_c"',
        '../rtl/a.sv // inline comment'
    ].join('\n'), path.join(root, 'sim/tb.f'));
    assert.deepEqual(fl.includeDirs, [
        path.join(root, 'inc_a'),
        path.join(root, 'inc_b'),
        path.join(root, 'inc_c')
    ]);
    assert.deepEqual(fl.files, [path.join(root, 'rtl/a.sv')]);

    const xpr = parseXprFile([
        '<Project>',
        '  <Option Name="IncludeDirs" Val="$PPRDIR/rtl/inc;$PPRDIR/common/inc"/>',
        '  <File Path="$PPRDIR/rtl/defs/global.svh">',
        '    <FileInfo><Attr Name="IsGlobalInclude" Val="1"/></FileInfo>',
        '  </File>',
        '</Project>'
    ].join('\n'), path.join(root, 'fpga.xpr'));
    assert.deepEqual(xpr.includeDirs, [
        path.join(root, 'rtl/inc'),
        path.join(root, 'common/inc'),
        path.join(root, 'rtl/defs')
    ]);
});

test('symlink/junction 环路不死循环且禁止逃逸出 workspaceRoot', t => {
    const outer = makeTempDir(t);
    const workspace = path.join(outer, 'ws');
    const outside = path.join(outer, 'secret');
    writeFiles(workspace, {
        'rtl/top.sv': '`include "secret.svh"\n`include "valid.svh"\n',
        'sub/valid.svh': '// valid\n'
    });
    writeFiles(outside, {
        'secret.svh': '// outside secret\n'
    });

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    try {
        fs.symlinkSync(path.join(workspace, 'rtl'), path.join(workspace, 'sub/loop_to_rtl'), linkType);
        fs.symlinkSync(outside, path.join(workspace, 'rtl/escape_link'), linkType);
    } catch (error) {
        t.skip(`symlink creation unavailable: ${error.message}`);
        return;
    }

    // 环路不会导致遍历死循环，且合法文件仍能命中
    const valid = resolveInclude('valid.svh', path.join(workspace, 'rtl/top.sv'), {workspaceRoot: workspace});
    assert.equal(valid.filePath, path.join(workspace, 'sub/valid.svh'));

    // 逃逸到 workspaceRoot 外的 symlink/junction 不得被返回
    const escaped = resolveInclude('escape_link/secret.svh', path.join(workspace, 'rtl/top.sv'), {workspaceRoot: workspace});
    assert.equal(escaped, null);
    const escapedFallback = resolveInclude('secret.svh', path.join(workspace, 'rtl/top.sv'), {workspaceRoot: workspace});
    assert.equal(escapedFallback, null);
});

test('自包含 FuseSoC .core 多模块依赖夹具：未显式传 workspaceRoot 时仅止于项目标志，精确解析 isp_fixed_math_functions.svh', t => {
    const root = makeTempDir(t);
    writeFiles(root, {
        '.git/HEAD': 'ref: refs/heads/main\n',
        'modules/isp/isp_cnr_bilateral/isp_cnr_bilateral.core': [
            'CAPI=2:',
            'name: user:rtl:isp_cnr_bilateral:2.0.0',
            'filesets:',
            '  rtl:',
            '    depend:',
            '    - ^user:rtl:isp_fixed_math:0.1.0',
            '    files:',
            '    - rtl/isp_cnr_bilateral_layout.svh: {is_include_file: true}',
            '    - rtl/isp_cnr_bilateral_axis.sv',
            'targets:',
            '  default:',
            '    filesets: [rtl]',
            '    toplevel: isp_cnr_bilateral_axis'
        ].join('\n'),
        'modules/isp/isp_cnr_bilateral/rtl/isp_cnr_bilateral_layout.svh': 'localparam integer P_LAYOUT = 1;\n',
        'modules/isp/isp_cnr_bilateral/rtl/isp_cnr_bilateral_axis.sv': '`include "isp_fixed_math_functions.svh"\nmodule isp_cnr_bilateral_axis; endmodule\n',
        'modules/isp/common/isp_fixed_math/isp_fixed_math.core': [
            'CAPI=2:',
            'name: user:rtl:isp_fixed_math:0.1.0',
            'filesets:',
            '  rtl:',
            '    files:',
            '    - rtl/isp_fixed_math_functions.svh: {is_include_file: true}'
        ].join('\n'),
        'modules/isp/common/isp_fixed_math/rtl/isp_fixed_math_functions.svh': 'function automatic int min_int(input int a, input int b); return a < b ? a : b; endfunction\n'
    });

    const axisPath = path.join(root, 'modules/isp/isp_cnr_bilateral/rtl/isp_cnr_bilateral_axis.sv');
    const expectedSvh = path.join(root, 'modules/isp/common/isp_fixed_math/rtl/isp_fixed_math_functions.svh');

    // 不传 workspaceRoot 时通过 .git 项目标志定位，跨模块 .core 仍能精确命中
    const resolved = resolveInclude('isp_fixed_math_functions.svh', axisPath);
    assert.ok(resolved);
    assert.equal(resolved.source, 'core');
    assert.equal(resolved.filePath, expectedSvh);

    const dirs = collectIncludeDirsForFile(axisPath);
    assert.ok(dirs.includes(path.join(root, 'modules/isp/isp_cnr_bilateral/rtl')));
    assert.ok(dirs.includes(path.dirname(expectedSvh)));
});

test('无项目标志的独立文件与显式空 workspaceRoots 不爬升到上层目录也不触发递归扫描', t => {
    const outer = makeTempDir(t);
    writeFiles(outer, {
        'standalone/top.sv': '`include "nested.svh"\n`include "sibling.svh"\n',
        'standalone/sibling.svh': '// same dir\n',
        'standalone/sub/nested.svh': '// nested should NOT be scanned without workspace marker\n',
        'upper_other/upper.svh': '// upper dir should NOT be scanned\n'
    });

    const standaloneFile = path.join(outer, 'standalone/top.sv');
    // 未传 workspaceRoot 且无 .git/fusesoc.conf：同目录仍命中，但禁止递归扫描 sub/ 或上层目录
    assert.equal(resolveInclude('sibling.svh', standaloneFile).source, 'relative');
    assert.equal(resolveInclude('nested.svh', standaloneFile), null);
    assert.equal(resolveInclude('upper.svh', standaloneFile), null);

    // 显式传入空 workspaceRoots: []（工作区外独立文件场景）：禁止退回 inferWorkspaceRoots 全盘扫描
    assert.equal(resolveInclude('nested.svh', standaloneFile, {workspaceRoots: []}), null);
    assert.deepEqual(collectIncludeDirsForFile(standaloneFile, {workspaceRoots: []}), [path.dirname(standaloneFile)]);
});

test('filesByBasename 传入外部索引时严格校验 symlink/junction 不逃逸 workspaceRoot', t => {
    const outer = makeTempDir(t);
    const workspace = path.join(outer, 'ws');
    const outside = path.join(outer, 'outside');
    writeFiles(workspace, {
        'rtl/top.sv': '`include "secret.svh"\n`include "valid.svh"\n',
        'sub/valid.svh': '// valid\n'
    });
    writeFiles(outside, {
        'secret.svh': '// outside secret\n'
    });

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const escapedDir = path.join(workspace, 'rtl/escape_link');
    try {
        fs.symlinkSync(outside, escapedDir, linkType);
    } catch (error) {
        t.skip(`symlink creation unavailable: ${error.message}`);
        return;
    }

    const injectedIndex = new Map([
        ['secret.svh', [path.join(escapedDir, 'secret.svh')]],
        ['valid.svh', [path.join(workspace, 'sub/valid.svh')]]
    ]);
    const fromFile = path.join(workspace, 'rtl/top.sv');

    assert.equal(
        resolveInclude('secret.svh', fromFile, {workspaceRoot: workspace, filesByBasename: injectedIndex}),
        null
    );
    assert.equal(
        resolveInclude('secret.svh', fromFile, {workspaceRoots: [], filesByBasename: injectedIndex}),
        null
    );
    assert.equal(
        resolveInclude('valid.svh', fromFile, {workspaceRoot: workspace, filesByBasename: injectedIndex}).filePath,
        path.join(workspace, 'sub/valid.svh')
    );
});

test('scanCache 区分 maxFiles 并在单目录内按 maxFiles 截断', t => {
    const root = makeTempDir(t);
    const files = {
        'rtl/top.sv': '`include "target_05.svh"\n'
    };
    for (let i = 0; i < 12; i++) {
        const idx = String(i).padStart(2, '0');
        files[`inc/a_file_${idx}.svh`] = `// f${idx}\n`;
    }
    files['inc/target_05.svh'] = '// target\n';
    writeFiles(root, files);

    const resolver = createIncludeResolver({workspaceRoot: root});
    const topFile = path.join(root, 'rtl/top.sv');

    // 先以 maxFiles: 3 缓存，单目录内即截断且后续更大 maxFiles 不应命中旧小缓存
    const smallHit = resolver.resolveInclude('target_05.svh', topFile, {maxFiles: 3});
    assert.equal(smallHit, null);

    const largeHit = resolver.resolveInclude('target_05.svh', topFile, {maxFiles: 100});
    assert.ok(largeHit);
    assert.equal(largeHit.filePath, path.join(root, 'inc/target_05.svh'));
});
