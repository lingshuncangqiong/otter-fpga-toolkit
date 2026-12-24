'use strict';

// Naming is checked on declarations and assignment targets from the same CST as
// the formatter. This is deliberately not an elaborator or a register-role lint.
const fs = require('node:fs');
const path = require('node:path');
const {parse} = require('../formatter/cst-layout');

const children = node => (node?.children || []).filter(Boolean);
const leaves = node => !node ? [] : Number.isInteger(node.start) ? [node] : children(node).flatMap(leaves);
const nodes = (node, tag) => !node ? [] : [...(node.tag === tag ? [node] : []), ...children(node).flatMap(n => nodes(n, tag))];
const directName = node => children(node).find(n => n.tag === 'SymbolIdentifier' || n.tag === 'EscapedIdentifier') ||
    leaves(children(node).find(n => n.tag === 'kUnqualifiedId'))[0];
const hasArray = node => nodes(node, 'kUnpackedDimensions').some(n => leaves(n).length);
const variablePrefix = /^(r|ri|ro|rs|rm)_.+/;
const axisFields = new Set(['tvalid', 'tready', 'tdata', 'tstrb', 'tkeep', 'tlast', 'tid', 'tdest', 'tuser', 'aclk', 'aresetn', 'aclken']);
const axiFields = new Set(['aclk', 'aresetn', ...['aw', 'ar'].flatMap(c =>
    ['id', 'addr', 'len', 'size', 'burst', 'lock', 'cache', 'prot', 'qos', 'region', 'user', 'valid', 'ready'].map(f => c + f)),
...['id', 'data', 'strb', 'last', 'user', 'valid', 'ready'].map(f => 'w' + f),
...['id', 'resp', 'user', 'valid', 'ready'].map(f => 'b' + f),
...['id', 'data', 'resp', 'last', 'user', 'valid', 'ready'].map(f => 'r' + f)]);
// Known AMD MIG APP names (UG586 User Interface). Exact spelling, port-prefix
// only: aliases need scoped exceptions; internal names and arrays still get checked.
const ddrAppFields = new Set([
    'app_addr', 'app_cmd', 'app_en', 'app_rdy',
    'app_wdf_data', 'app_wdf_wren', 'app_wdf_end', 'app_wdf_mask', 'app_wdf_rdy',
    'app_rd_data', 'app_rd_data_valid', 'app_rd_data_end',
    'init_calib_complete'
]);
const xpmFifoPorts = new Set([
    'clk', 'srst', 'rst', 'wr_clk', 'rd_clk', 'sleep',
    'din', 'wr_en', 'full', 'almost_full', 'prog_full', 'wr_ack', 'overflow', 'wr_data_count', 'wr_rst_busy',
    'dout', 'rd_en', 'empty', 'almost_empty', 'prog_empty', 'data_valid', 'underflow', 'rd_data_count', 'rd_rst_busy',
    'injectsbiterr', 'injectdbiterr', 'sbiterr', 'dbiterr',
]);

function instanceModuleType(dataType) {
    const localRoot = children(dataType).find(n => n.tag === 'kLocalRoot');
    if (!localRoot) return directName(dataType);
    const qualified = children(localRoot).find(n => n.tag === 'kQualifiedId');
    const target = qualified ? children(qualified).filter(n => n.tag === 'kUnqualifiedId').at(-1) : localRoot;
    const unqual = children(target).find(n => n.tag === 'kUnqualifiedId');
    return directName(unqual || target);
}

function standardPort(name) {
    const parts = name.toLowerCase().split('_');
    if (!/^[sm][0-9]*$/.test(parts[0]) || parts.some(p => !/^[a-z0-9]+$/.test(p))) return false;
    const protocol = parts.slice(1, -1).find(p => ['axis', 'axi', 'axil'].includes(p));
    return protocol && (protocol === 'axis' ? axisFields : axiFields).has(parts.at(-1));
}

function validateOptions(options, lineCount) {
    const start = options.startLine ?? 1, end = options.endLine ?? lineCount;
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
        throw new Error('invalid 1-based inclusive line range');
    }
    if (end > lineCount) throw new Error(`line range exceeds file length ${lineCount}`);
    const exceptions = options.exceptions ?? [];
    if (!Array.isArray(exceptions)) throw new Error('exceptions must be an array');
    const keys = new Set();
    for (const entry of exceptions) {
        if (entry && typeof entry === 'object' && Object.keys(entry).some(key => !['module', 'name', 'reason'].includes(key))) {
            throw new Error('naming exception supports only module, name and reason; unknown fields are not allowed');
        }
        if (!entry || typeof entry !== 'object' ||
            !/^[A-Za-z_$][\w$]*$/.test(entry.module || '') ||
            !/^[A-Za-z_$][\w$]*$/.test(entry.name || '') ||
            typeof entry.reason !== 'string' || !entry.reason.trim()) {
            throw new Error('each exception requires an exact module, identifier name and nonempty reason; patterns are not supported');
        }
        const key = `${entry.module}\0${entry.name}`;
        if (keys.has(key)) throw new Error(`duplicate naming exception: ${entry.module}.${entry.name}`);
        keys.add(key);
    }
    return {start, end, exceptions};
}

function checkNamingText(text, options = {}) {
    if (typeof text !== 'string' && !Buffer.isBuffer(text)) throw new TypeError('RTL text must be a string or Buffer');
    let original = Buffer.isBuffer(text) ? new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(text) : text;
    if (original.startsWith('\uFEFF')) original = original.slice(1);
    const range = validateOptions(options, original.split('\n').length);
    const {source, tree} = parse(Buffer.from(original), {readOnly: true, ...options});
    const diagnostics = [], skipped = [], exceptionsUsed = [];
    const records = [], assignments = [], pendingPorts = [], instances = [];
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) if (source[i] === 10) lineStarts.push(i + 1);
    const raw = node => source.subarray(node.start, node.end).toString('utf8');
    function location(node) {
        const offset = node?.start ?? leaves(node)[0]?.start ?? 0;
        let low = 0, high = lineStarts.length;
        while (low + 1 < high) {
            const middle = (low + high) >> 1;
            if (lineStarts[middle] <= offset) low = middle; else high = middle;
        }
        return {line: low + 1, column: source.subarray(lineStarts[low], offset).toString('utf8').length + 1};
    }
    const selected = item => item.line >= range.start && item.line <= range.end;
    function skip(module, node, reason, name) {
        const entry = {module, ...(name ? {name} : {}), ...location(node), reason};
        if (selected(entry)) skipped.push(entry);
    }
    function scope(parent, module, container = 'module') {
        return {parent, module, container, symbols: new Map(), children: new Map()};
    }
    let fileScope = null;
    const getFileScope = () => (fileScope ||= scope(null, '<file>', 'file'));
    function add(current, node, kind, array = false, extra = {}) {
        if (!node) return;
        const name = raw(node), previous = current.symbols.get(name);
        // Non-ANSI output declarations may repeat as reg/wire in the module body.
        if (previous?.kind === 'port' && kind !== 'port') { previous.array ||= array; return; }
        if (previous && kind === 'port') { previous.superseded = true; array ||= previous.array; }
        const record = {module: current.module, name, node, kind, array, drivers: new Set(), ...location(node), ...extra};
        current.symbols.set(name, record);
        records.push(record);
        return record;
    }
    function lookup(current, name) {
        for (let s = current; s; s = s.parent) if (s.symbols.has(name)) return s.symbols.get(name);
    }
    function lookupTargets(current, target) {
        if (!target.path.length) {
            const found = lookup(current, target.base);
            return found ? [found] : [];
        }
        // Resolve named generate-block hierarchical paths (e.g. g_meta.ro_meta)
        // before falling back to local struct/union declarations (e.g. r_s.field).
        for (let s = current; s; s = s.parent) {
            if (s.children.has(target.base)) {
                let scopes = s.children.get(target.base);
                for (let i = 0; i < target.path.length - 1; i++) {
                    scopes = scopes.flatMap(sub => sub.children.get(target.path[i]) || []);
                }
                const resolved = scopes.map(sub => sub.symbols.get(target.path.at(-1))).filter(Boolean);
                if (resolved.length) return resolved;
            }
            if (s.symbols.has(target.base)) {
                return [s.symbols.get(target.base)];
            }
        }
        return [];
    }
    function lhsTargets(node) {
        if (!node) return [];
        if (node.tag === 'kReference') {
            const root = children(node).find(n => n.tag === 'kLocalRoot');
            const baseNode = directName(root);
            if (!baseNode || !['SymbolIdentifier', 'EscapedIdentifier'].includes(baseNode.tag)) return [];
            const pathParts = [];
            for (const ext of children(node)) {
                if (ext.tag !== 'kHierarchyExtension') continue;
                const extNode = directName(ext);
                if (!extNode || !['SymbolIdentifier', 'EscapedIdentifier'].includes(extNode.tag)) return [];
                pathParts.push(raw(extNode));
            }
            return [{base: raw(baseNode), path: pathParts}];
        }
        return children(node).flatMap(lhsTargets);
    }
    function recordParamDeclaration(targetScope, node, context) {
        const kind = context.excluded || context.procedural ? 'excluded' : 'parameter';
        const type = children(node).find(n => n.tag === 'kParamType');
        add(targetScope, directName(type), kind, hasArray(type));
        for (const item of [...nodes(node, 'kParameterAssign'), ...nodes(node, 'kTypeAssignment')]) {
            add(targetScope, directName(item), kind, hasArray(item));
        }
    }
    function visit(node, current = null, context = {}) {
        if (!node) return;
        if (node.tag === 'kPreprocessorInclude') {
            skip(current?.module || '<file>', node, '`include 未展开，引用文件中的声明/驱动未检查');
            return;
        }
        if (node.tag === 'kMacroCall') {
            skip(current?.module || '<file>', node, '宏未展开，宏生成的声明/驱动未检查');
            return;
        }
        if (node.tag === 'kModuleDeclaration') {
            const header = children(node).find(n => n.tag === 'kModuleHeader');
            const name = directName(header) || children(header).find(n => Number.isInteger(n.start) &&
                !['module', 'macromodule', 'automatic', 'static', ';'].includes(n.tag));
            if (!name) return skip('<file>', node, '无法识别模块名');
            current = scope(null, raw(name), 'module');
            for (const child of children(node)) visit(child, current, {});
            return;
        }
        if (node.tag === 'kPackageDeclaration') {
            const name = directName(node) || children(node).find(n => Number.isInteger(n.start) &&
                !['package', 'automatic', 'static', ';'].includes(n.tag));
            if (!name) return skip('<file>', node, '无法识别 package 名');
            current = scope(null, raw(name), 'package');
            for (const child of children(node)) visit(child, current, {});
            return;
        }
        if (['kFunctionDeclaration', 'kTaskDeclaration'].includes(node.tag)) {
            // Keep local symbols for shadowing; a routine's write to a module
            // variable has an unknown caller context and is reported as skipped.
            current = scope(current, current?.module || '<file>', current?.container || 'file');
            context = {...context, excluded: true};
            for (const child of children(node)) visit(child, current, context);
            return;
        }
        if (!current) {
            if (['kInterfaceDeclaration', 'kClassDeclaration', 'kProgramDeclaration'].includes(node.tag)) {
                skip('<file>', node, '当前检查范围为 module/package 声明');
                return;
            }
            if (node.tag === 'kParamDeclaration' && leaves(node)[0]?.tag === 'localparam') {
                recordParamDeclaration(getFileScope(), node, context);
                return;
            }
            if (['kParamDeclaration', 'kDataDeclaration', 'kNetDeclaration', 'kTypeDeclaration',
                'kModulePortDeclaration'].includes(node.tag)) {
                skip('<file>', node, '模块外声明缺少 module 上下文；当前未检查其命名');
                return;
            }
            for (const child of children(node)) visit(child, current, context);
            return;
        }
        if (['kGenerateBlock', 'kSeqBlock', 'kParBlock', 'kForLoopStatement', 'kLoopGenerateConstruct'].includes(node.tag)) {
            const childScope = scope(current, current.module, current.container);
            if (node.tag === 'kGenerateBlock') {
                const beginNode = children(node).find(n => n.tag === 'kBegin');
                const labelNode = directName(children(beginNode).find(n => n.tag === 'kLabel'));
                if (labelNode) {
                    const label = raw(labelNode);
                    if (!current.children.has(label)) current.children.set(label, []);
                    current.children.get(label).push(childScope);
                }
            }
            current = childScope;
        }
        if (['kAlwaysStatement', 'kInitialStatement', 'kFinalStatement'].includes(node.tag)) context = {...context, procedural: true};
        if (node.tag === 'kContinuousAssignmentStatement') context = {...context, continuous: true};
        if (node.tag === 'kTypeDeclaration') {
            if (!context.excluded && !context.procedural) skip(current.module, node, 'typedef/枚举类型及成员命名未覆盖');
            return;
        }
        if (node.tag === 'kPortDeclarationList') {
            let direction;
            for (const port of children(node)) {
                if (port.tag === 'kPortDeclaration') {
                    const explicitDirection = children(port).find(n => ['input', 'output', 'inout', 'ref'].includes(n.tag))?.tag;
                    const type = children(port).find(n => n.tag === 'kDataType');
                    const interfaceType = children(type).some(n => n.tag === 'kInterfacePortHeader');
                    const ambiguousType = !explicitDirection && children(type).some(n => n.tag === 'kLocalRoot');
                    // Interface/modport names do not inherit a preceding input/output.
                    // A directionless named type may be an interface or a typedef;
                    // without elaboration, also leave its following names unresolved.
                    direction = interfaceType || ambiguousType ? undefined : explicitDirection ?? direction;
                    const name = directName(port);
                    if (name) add(current, name, 'port', hasArray(port), {direction});
                    else skip(current.module, port, '未覆盖的端口声明结构');
                } else if (port.tag === 'kPort') {
                    const reference = nodes(port, 'kPortReference')[0], name = directName(reference);
                    if (name && direction) add(current, name, 'port', hasArray(port), {direction});
                    else if (name) pendingPorts.push({current, node: name});
                    else skip(current.module, port, '未覆盖的端口表达式/接口结构');
                }
            }
            return;
        }
        if (node.tag === 'kModulePortDeclaration') {
            const direction = children(node).find(n => ['input', 'output', 'inout', 'ref'].includes(n.tag))?.tag;
            for (const item of nodes(node, 'kIdentifierUnpackedDimensions')) {
                add(current, directName(item), 'port', hasArray(item), {direction});
            }
            return;
        }
        if (context.excluded && node.tag === 'kPortItem') {
            const item = nodes(node, 'kDataTypeImplicitBasicIdDimensions')[0];
            add(current, directName(item), 'excluded');
            return;
        }
        if (context.excluded && node.tag === 'kTFPortDeclaration') {
            for (const item of nodes(node, 'kTFVariableIdentifier')) add(current, directName(item), 'excluded');
            return;
        }
        if (node.tag === 'kParamDeclaration') {
            recordParamDeclaration(current, node, context);
            return;
        }
        if (node.tag === 'kDataDeclaration' || node.tag === 'kNetDeclaration') {
            const net = node.tag === 'kNetDeclaration';
            const dataType = children(nodes(node, 'kInstantiationType')[0]).find(n => n.tag === 'kDataType');
            const type = children(dataType).find(n => n.tag === 'kDataTypePrimitive');
            const primitive = leaves(type)[0]?.tag;
            const variables = net ? [...nodes(node, 'kNetVariable'), ...nodes(node, 'kNetDeclarationAssignment')]
                : nodes(node, 'kRegisterVariable');
            for (const item of variables) {
                const kind = context.excluded || context.procedural ? 'excluded' : net ? 'net' :
                    ['reg', 'integer', 'int', 'shortint', 'longint', 'byte'].includes(primitive) ? 'variable' :
                    ['logic', 'bit', 'struct'].includes(primitive) ? 'logic' : 'unsupported';
                const record = add(current, directName(item), kind, hasArray(item));
                if (record?.kind === 'logic' && nodes(item, 'kTrailingAssign').length) record.drivers.add('procedural');
            }
            if (!net && !context.excluded && !context.procedural) {
                const modId = instanceModuleType(dataType);
                const moduleType = modId ? raw(modId) : null;
                for (const inst of nodes(node, 'kGateInstance')) {
                    const instId = directName(inst);
                    if (instId) {
                        instances.push({module: current.module, name: raw(instId), moduleType, ...location(instId)});
                    }
                }
            }
            // Named port maps are not declarations of local data signals;
            // instance names themselves only undergo advisory u_xx vs xx_U0 style checks.
            return;
        }
        if (node.tag === 'kGenvarDeclaration') {
            for (const name of leaves(nodes(node, 'kIdentifierList')[0]).filter(n => n.tag === 'SymbolIdentifier')) add(current, name, 'excluded');
            return;
        }
        if (node.tag === 'kForInitialization' && children(node).some(n => ['kDataType', 'genvar'].includes(n.tag))) {
            add(current, directName(node), 'excluded');
            return;
        }
        const left = children(node).find(n => n.tag === 'kLPValue');
        if (left && ['kNetVariableAssignment', 'kNonblockingAssignmentStatement', 'kAssignModifyStatement', 'kIncrementDecrementExpression'].includes(node.tag)) {
            const kind = context.excluded ? 'unknown' : context.continuous ? 'continuous' : context.procedural ? 'procedural' : 'unknown';
            const right = leaves(children(node).find(n => n.tag === 'kExpression'));
            const direct = ['kNetVariableAssignment', 'kNonblockingAssignmentStatement'].includes(node.tag);
            const rightName = direct && right.length === 1 && right[0].tag === 'SymbolIdentifier' ? raw(right[0]) : undefined;
            assignments.push({current, targets: lhsTargets(left), kind, rightName});
        }
        for (const child of children(node)) visit(child, current, context);
    }
    visit(tree);
    for (const item of pendingPorts) {
        if (lookup(item.current, raw(item.node))?.kind !== 'port') skip(item.current.module, item.node, '端口方向/接口类型未解析；需明确接口合同', raw(item.node));
    }
    for (const assignment of assignments) {
        for (const target of assignment.targets) {
            for (const symbol of lookupTargets(assignment.current, target)) symbol.drivers.add(assignment.kind);
        }
    }
    const portsByModule = new Map();
    for (const record of records) {
        if (record.kind !== 'port' || record.superseded) continue;
        if (!portsByModule.has(record.module)) portsByModule.set(record.module, []);
        portsByModule.get(record.module).push(record);
    }
    const moduleStandardPorts = new Map();
    for (const [moduleName, modulePorts] of portsByModule) {
        const names = new Set(modulePorts.map(p => p.name.toLowerCase()));
        const exempt = new Set();
        const hasSlaveRV = ['s_valid', 's_ready', 's_payload', 's_data'].filter(n => names.has(n)).length >= 2 ||
            (names.has('s_valid') && names.has('s_ready'));
        const hasMasterRV = ['m_valid', 'm_ready', 'm_payload', 'm_data'].filter(n => names.has(n)).length >= 2 ||
            (names.has('m_valid') && names.has('m_ready'));
        if (hasSlaveRV) for (const n of ['s_valid', 's_ready', 's_payload', 's_data']) exempt.add(n);
        if (hasMasterRV) for (const n of ['m_valid', 'm_ready', 'm_payload', 'm_data']) exempt.add(n);
        if (names.has('wr_en') && names.has('rd_en') && (names.has('din') || names.has('dout')) && (names.has('full') || names.has('empty'))) {
            for (const n of xpmFifoPorts) exempt.add(n);
        }
        moduleStandardPorts.set(moduleName, exempt);
    }
    const isStandardModulePort = record => standardPort(record.name) ||
        Boolean(moduleStandardPorts.get(record.module)?.has(record.name.toLowerCase()));

    function diagnostic(record, rule, message, suggestion, severity = 'error') {
        const {module, name, line, column} = record;
        diagnostics.push({rule, severity, module, name, line, column, message, suggestion});
    }
    const prefixed = (prefix, name) => prefix + name.replace(/^(?:i|o|w|r|ri|ro|rs|rm)_/, '');
    let checked = 0;
    for (const record of records) {
        if (!selected(record) || record.kind === 'excluded' || record.superseded) continue;
        const exception = range.exceptions.find(e => e.module === record.module && e.name === record.name);
        if (exception) {
            exceptionsUsed.push({...exception, line: record.line, column: record.column});
            continue;
        }
        if (record.node.tag === 'EscapedIdentifier') {
            skip(record.module, record.node, 'escaped identifier 保留原名，未生成改名建议', record.name);
            continue;
        }
        if (record.kind === 'logic') {
            if (record.drivers.size !== 1 || record.drivers.has('unknown')) {
                skip(record.module, record.node, 'logic/bit 驱动未确定或混合；不凭类型推断寄存/线型角色', record.name);
                continue;
            }
            record.kind = record.drivers.has('procedural') ? 'variable' : 'net';
        }
        if (record.kind === 'unsupported') {
            skip(record.module, record.node, '未覆盖的内部数据类型；不推断其业务角色', record.name);
            continue;
        }
        if (record.kind === 'port' && !['input', 'output'].includes(record.direction)) {
            skip(record.module, record.node, 'inout/ref/接口端口需明确命名合同', record.name);
            continue;
        }
        checked++;
        if (record.kind === 'port') {
            const prefix = record.direction === 'input' ? 'i_' : 'o_';
            if (!isStandardModulePort(record) && !ddrAppFields.has(record.name) &&
                !(record.name.startsWith(prefix) && record.name.length > prefix.length)) {
                diagnostic(record, 'port-prefix', `${record.direction} 普通端口使用 ${prefix} 前缀；固定接口请提供精确例外`, prefixed(prefix, record.name));
            }
        } else if (record.kind === 'parameter' && !/^P_.+/.test(record.name)) {
            diagnostic(record, 'parameter-prefix', 'parameter/localparam 使用 P_ 前缀', 'P_' + record.name);
        } else if (record.kind === 'net' && !/^w_.+/.test(record.name)) {
            diagnostic(record, 'net-prefix', '内部 net/连续赋值 logic 使用 w_ 前缀', prefixed('w_', record.name));
        } else if (record.kind === 'variable' && !variablePrefix.test(record.name)) {
            diagnostic(record, 'variable-prefix', '内部过程变量使用 r_/ri_/ro_/rs_/rm_；前缀不证明其寄存角色', prefixed('r_', record.name));
        }
        if (record.array && !record.name.endsWith('_array') && !(record.kind === 'port' && standardPort(record.name))) {
            diagnostic(record, 'array-suffix', 'unpacked 数组使用 _array 后缀', record.name + '_array');
        }
    }
    // This is an advisory for a proven direct port connection, not a ban on
    // words such as "in_range". Prefixes alone cannot establish register roles.
    const warned = new Set();
    for (const assignment of assignments) {
        if (assignment.targets.length !== 1 || assignment.targets[0].path.length || !assignment.rightName) continue;
        const left = lookup(assignment.current, assignment.targets[0].base);
        const right = lookup(assignment.current, assignment.rightName);
        let candidate, suggestion;
        if (assignment.kind === 'procedural' && left?.kind === 'variable' && right?.kind === 'port' &&
            right.direction === 'input' && right.name.startsWith('in_') && left.name === `ri_${right.name}`) {
            candidate = left; suggestion = 'ri_' + right.name.slice(3);
        } else if (assignment.kind === 'continuous' && left?.kind === 'port' && left.direction === 'output' &&
            left.name.startsWith('out_') && right?.kind === 'variable' && right.name === `ro_${left.name}`) {
            candidate = right; suggestion = 'ro_' + left.name.slice(4);
        }
        if (!candidate || !selected(candidate) || warned.has(candidate) ||
            range.exceptions.some(e => e.module === candidate.module && e.name === candidate.name)) continue;
        warned.add(candidate);
        diagnostic(candidate, 'redundant-direction',
            '直接端口连接中可能重复了方向词；请核对业务主体，提示不判断寄存级是否必要', suggestion, 'warning');
    }
    // Advisory port-level checks: video timing order (hs/vs/de) and *_ram_* completeness.
    const ramRequired = [
        {role: 'clk', dir: 'input'},
        {role: 'en', dir: 'input'},
        {role: 'we', dir: 'input'},
        {role: 'addr', dir: 'input'},
        {role: 'wdata', dir: 'input'},
        {role: 'rdata', dir: 'output'},
    ];
    for (const modulePorts of portsByModule.values()) {
        const timingGroups = new Map();
        const ramGroups = new Map();
        const ramClkStems = new Set();
        for (const port of modulePorts) {
            const timingMatch = port.name.match(/^(?:(?:i|o)_)?([a-z0-9_]*?_)?(hs(?:ync)?|vs(?:ync)?|de)$/i);
            if (timingMatch && ['input', 'output'].includes(port.direction)) {
                const stem = (timingMatch[1] || '').toLowerCase();
                const rawRole = timingMatch[2].toLowerCase();
                const role = rawRole.startsWith('hs') ? 'hs' : rawRole.startsWith('vs') ? 'vs' : 'de';
                const key = `${port.direction}:${stem}`;
                if (!timingGroups.has(key)) timingGroups.set(key, []);
                timingGroups.get(key).push({port, role, rank: {hs: 0, vs: 1, de: 2}[role]});
            }
            const indClkMatch = port.name.match(/^i_clk_((?:[a-z0-9_]+_)?)ram$/i);
            if (indClkMatch && port.direction === 'input') {
                ramClkStems.add((indClkMatch[1] || '').toLowerCase());
            }
            const ramMatch = port.name.match(/^(i|o)_((?:[a-z0-9_]+_)?)ram_(clk|en|we|addr|wdata|rdata)$/i);
            if (ramMatch) {
                const prefix = ramMatch[1].toLowerCase();
                const stem = (ramMatch[2] || '').toLowerCase();
                const role = ramMatch[3].toLowerCase();
                if (!ramGroups.has(stem)) ramGroups.set(stem, {ports: [], roles: new Set(), hasMasterShape: false});
                const group = ramGroups.get(stem);
                group.ports.push({port, prefix, role});
                if ((prefix === 'o' && role !== 'rdata') || (prefix === 'i' && role === 'rdata')) {
                    group.hasMasterShape = true;
                } else {
                    group.roles.add(role);
                }
            }
        }
        for (const entries of timingGroups.values()) {
            if (entries.length < 2) continue;
            let maxRank = -1;
            let firstBad = null;
            for (const entry of entries) {
                if (entry.rank < maxRank && !firstBad) firstBad = entry;
                if (entry.rank > maxRank) maxRank = entry.rank;
            }
            if (!firstBad || !selected(firstBad.port)) continue;
            if (range.exceptions.some(e => e.module === firstBad.port.module && e.name === firstBad.port.name)) continue;
            const actualOrder = entries.map(e => e.port.name);
            const expectedOrder = [...entries].sort((a, b) => a.rank - b.rank).map(e => e.port.name);
            diagnostic(
                firstBad.port,
                'video-timing-port-order',
                `视频时序控制端口建议按 hs、vs、de 顺序排列（rule01 §4）；当前为 ${actualOrder.join(', ')}`,
                `按 ${expectedOrder.join(', ')} 顺序排列`,
                'warning'
            );
        }
        for (const [stem, group] of ramGroups) {
            if (group.hasMasterShape || group.roles.size === 0) continue;
            const anchor = group.ports[0].port;
            if (!selected(anchor)) continue;
            if (group.ports.some(p => range.exceptions.some(e => e.module === p.port.module && e.name === p.port.name))) continue;
            const roles = new Set(group.roles);
            if (ramClkStems.has(stem) || ramClkStems.has(stem.replace(/^cfg_/, '')) ||
                (ramGroups.size === 1 && ramClkStems.size === 1)) {
                roles.add('clk');
            }
            const writeOnly = !roles.has('rdata') && (roles.has('we') || roles.has('wdata'));
            const readOnly = !roles.has('we') && !roles.has('wdata') && /(?:^|_)(?:rd|read|rom)_$/i.test(stem);
            const required = writeOnly ? ramRequired.filter(r => r.role !== 'rdata')
                : readOnly ? ramRequired.filter(r => r.role !== 'we' && r.role !== 'wdata')
                    : ramRequired;
            const missing = required
                .filter(req => !roles.has(req.role))
                .map(req => `${req.dir === 'output' ? 'o' : 'i'}_${stem}ram_${req.role}`);
            if (!missing.length) continue;
            diagnostic(
                anchor,
                'ram-port-bundle',
                `*_ram_* 端口组 (${stem}ram_*) 缺少独立时钟完整接口：${missing.join(', ')}（rule03 §7）`,
                `补充 ${missing.join(', ')}`,
                'warning'
            );
        }
    }
    for (const inst of instances) {
        if (!selected(inst) || !/^u_/i.test(inst.name)) continue;
        const exception = range.exceptions.find(e => e.module === inst.module && e.name === inst.name);
        if (exception) {
            exceptionsUsed.push({...exception, line: inst.line, column: inst.column});
            continue;
        }
        const suffixBase = (inst.moduleType || inst.name.slice(2)).replace(/[^A-Za-z0-9_$]/g, '');
        diagnostic(
            inst,
            'instance-name-style',
            `模块例化名 ${inst.name} 使用了 u_xx 前缀风格；请改用 <模块/职责>_U0 后缀编号风格（rule04 §7）`,
            `${suffixBase || 'mod'}_U0`,
            'warning'
        );
    }
    diagnostics.sort((a, b) => a.line - b.line || a.column - b.column || a.rule.localeCompare(b.rule));
    skipped.sort((a, b) => a.line - b.line || a.column - b.column);
    return {diagnostics, skipped, exceptionsUsed, checked};
}

function checkNamingFile(file, options = {}) {
    const absolutePath = path.resolve(file);
    if (!/\.(v|sv|vh|svh)$/i.test(absolutePath)) throw new Error('only .v/.sv/.vh/.svh files are supported');
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) throw new Error(`file not found: ${absolutePath}`);
    const realPath = fs.realpathSync(absolutePath);
    if (options.projectRoot) {
        const relative = path.relative(fs.realpathSync(options.projectRoot), realPath);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            throw new Error('file must stay inside the selected project');
        }
    }
    return {absolutePath, ...checkNamingText(fs.readFileSync(realPath), options)};
}

module.exports = {checkNamingText, checkNamingFile};
