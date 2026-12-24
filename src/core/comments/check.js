'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {parse} = require('../formatter/cst-layout');
const {splitMarkdownTableCells} = require('../formatter/header-table');
const {maskNonCode} = require('../rtl/rtl-parser');
const {findAllWaveDromBlocks} = require('../waveform/wavedrom-parser');

const HEADER_FIELDS = ['Company', 'Engineer', 'Create Date', 'Design Name', 'Module Name',
    'Project Name', 'Target Devices', 'Tool Versions', 'Description', 'Dependencies',
    'Revision', 'Additional Comments'];
const HEADER_PLACEHOLDER_VALUES = /^(?:none|n\/a|na|tbd|todo|null|nil|无|暂无|未确认|未绑定|通用|略|-+|<[^>\r\n]+>)$/i;
const COPIED_EXAMPLE_METADATA_RE = /(?:RTL Skill Standard Reference Suite|xc7z100ffg900-2)/i;
const PLACEHOLDER_MODULE_NAME_RE = /^(?:module_name|user_module|common_module|generic_module|demo_module|template_module|xxx_module|placeholder_module)$/i;
const ADDITIONAL_COMMENTS_EMPTY_RE = /^(?:none|n\/a|na|tbd|todo|nothing|no\s+additional\s+comments?|no\s+special\s+(?:notes?|requirements?)|无|暂无|没有额外事项|无额外(?:说明|备注|事项)|无特殊(?:说明|事项|要求)|无补充(?:说明|备注)|无其[他它](?:说明|备注)|无需额外说明|暂无额外说明|略|-+)$/i;
const REDUNDANT_CATEGORY_TAG_RE = /^\[(?:时钟|复位|输入|输出|配置|控制|数据|状态|握手|接口)\]\s*/;
const DEPRECATED_HEADER_SECTIONS = [
    '典型应用场景与参数模板',
    '典型应用场景',
    '典型应用配置',
    '应用场景与参数模板',
    '功能场景与参数模板',
    'Typical Application Configurations',
    'Typical Applications',
    'Application Scenarios',
];
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const DEPRECATED_SECTION_RE = new RegExp(
    `^(?:#+\\s*|\\d+[.)、]\\s*|[-*•]\\s*)?(?:${DEPRECATED_HEADER_SECTIONS.map(escapeRegExp).join('|')})(?:\\s|[(:：]|$)`,
    'i'
);
const FILLER_COMMENT_PATTERNS = [
    /^(?:本模块(?:功能)?(?:主要)?(?:用于|用来|实现|完成)+(?:上述|如下|以下|该|相关)?功能|具体(?:功能|实现)(?:如下|见下)|实现(?:如下|上述|相关)?功能|逻辑清晰|结构清晰|代码自解释|功能简单无需过多说明|按(?:编码|设计)?规范(?:编写|实现|完成)?|符合(?:编码|设计)?规范(?:要求)?|已按(?:要求|规范)实现|按(?:上述|以上|如下)说明实现|确保时序收敛|保证(?:数据|功能)正确性?|提高系统稳定性|便于后续维护(?:与|和)?扩展|方便后续扩展|请参考代码|详见代码|如上所述|同上|暂无补充|无其他补充|无额外补充|暂无其他说明)[。！!.]*$/i,
];
const SECTIONS = ['function', 'parameter', 'port', 'mechine', 'reg', 'wire', 'component', 'assign', 'always'];
const NOT_COVERED = [
    '注释是否准确解释职责、协议、算法、reset、latency 和实际 RTL 行为，需要人工审阅或相应行为证据。',
    '参数字典只对照名称，不判断类型、默认值、范围、说明或应用场景是否正确。',
    '不检查注释长度、场景数量、逐行注释或声明是否位于正确分区。',
    'WaveDrom 只检查已识别图块的 JSON5/root 语法及简单标签数量；不验证渲染、RTL 时序、phase/period 或复杂波形语义。未围栏的无效隐式图块不会被现有解析器识别。'
];
const children = node => (node?.children || []).filter(Boolean);
const leaves = node => !node ? [] : Number.isInteger(node.start) ? [node] : children(node).flatMap(leaves);
const nodes = (node, tag) => !node ? [] : [...(node.tag === tag ? [node] : []), ...children(node).flatMap(n => nodes(n, tag))];
const directName = node => children(node).find(n => ['SymbolIdentifier', 'EscapedIdentifier'].includes(n.tag)) ||
    leaves(children(node).find(n => n.tag === 'kUnqualifiedId'))[0];
const SEPARATOR_NODES = new Set(['kFormalParameterList', 'kPortDeclarationList', 'kModulePortDeclaration',
    'kParamDeclaration', 'kParameterAssignList', 'kNetDeclaration', 'kNetVariableDeclarationAssign',
    'kGenvarDeclaration', 'kTypeDeclaration']);
const RESET_RHS_NAME_RE = /^\\?(?:i_(?:[A-Za-z0-9]+_)*[sa]?rst(?:_n)?|[sa]?rst(?:_n)?|(?!(?:r|ri|ro|rs|rm|w)_)[A-Za-z0-9]+(?:_[A-Za-z0-9]+)*_rst_n)$/;

// Verible supplies code-token spans. Scan only their gaps for comments, excluding
// strings/escaped identifiers in unexpanded preprocessor branches in those gaps.
function commentsFromTokens(source, tokens) {
    const comments = [];
    let start = 0;
    for (const token of [...tokens, {start: source.length, end: source.length}]) {
        if (token.start > start) {
            const gap = source.subarray(start, token.start).toString('utf8');
            const pattern = /\\[^\s]+|"(?:\\[\s\S]|[^"\\])*"|(\/\/[^\r\n]*|\/\*[\s\S]*?\*\/)/g;
            for (const match of gap.matchAll(pattern)) {
                if (!match[1]) continue;
                const offset = start + Buffer.byteLength(gap.slice(0, match.index));
                comments.push({start: offset, end: offset + Buffer.byteLength(match[1]), text: match[1]});
            }
        }
        start = Math.max(start, token.end);
    }
    return comments;
}

function checkStructure(source, tree, tokens, line, report) {
    for (let i = 1; i < tokens.length; i++) {
        const next = tokens[i];
        if (next.tag !== 'else') continue;
        // A named block can close with "end : label" before the else.
        const end = tokens[i - 2]?.tag === ':' ? tokens[i - 3] : tokens[i - 1];
        if (end?.tag === 'end' && line(end.start) === line(next.start)) {
            report('end-else-same-line', 'warning', next.start, '请按 rule02 §3.2 将 else 与前一个 end 分行。');
        }
    }

    function checkSeparators(node) {
        for (const token of children(node)) {
            if (token.tag !== ',' && token.tag !== ';') continue;
            let offset = token.end;
            while (source[offset] === 32 || source[offset] === 9) offset++;
            if (offset > token.end && source[offset] === 47 && source[offset + 1] === 47) {
                report('comment-space-after-sep', 'warning', token.start, '声明或端口的分隔符与 // 之间不留空格。');
            }
        }
    }

    function visit(node) {
        if (SEPARATOR_NODES.has(node.tag)) checkSeparators(node);
        if (node.tag === 'kDataDeclaration' || node.tag === 'kGateInstanceRegisterVariableList') {
            // Verible shares these nodes between variable declarations and module instances.
            if (nodes(node, 'kRegisterVariable').length) checkSeparators(node);
        }
        if (node.tag === 'kNetDeclaration' && leaves(node)[0]?.tag === 'wire') {
            for (const declaration of nodes(node, 'kNetDeclarationAssignment')) {
                report('wire-decl-assign', 'warning', leaves(declaration)[0].start,
                    '请分开书写内部 wire 声明与 assign（rule01 §7.2）。');
            }
        }
        if (node.tag === 'kContinuousAssignmentStatement') {
            for (const assignment of nodes(node, 'kNetVariableAssignment')) {
                const rhs = children(assignment).find(n => n.tag === 'kExpression');
                const reset = nodes(rhs, 'kReference').map(reference =>
                    directName(children(reference).find(n => n.tag === 'kLocalRoot')))
                    .find(id => id && RESET_RHS_NAME_RE.test(source.subarray(id.start, id.end).toString('utf8')));
                if (reset) {
                    const resetName = source.subarray(reset.start, reset.end).toString('utf8');
                    report('reset-in-assign', 'hint', reset.start,
                        `assign 右侧引用 ${resetName}，请核对是否属于接口合同要求的专用复位结构（rule02 §1.2）。`);
                }
            }
        }
        if (node.tag === 'kCaseStatement') {
            const casexTok = children(node).find(n => n.tag === 'casex');
            if (casexTok) {
                report('casex-usage', 'warning', casexTok.start,
                    '请避免使用 casex（会将 X/Z 当作通配掩盖未知态传播）；请按工程规范改用 case 或 casez 配合明确 default。');
            }
        }
        children(node).forEach(visit);
    }
    visit(tree);
}

function isValidRevisionDate(date) {
    const m = date.match(/^(\d{4})\/(\d{2})\/(\d{2})$/);
    if (!m) return false;
    const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return false;
    const utc = new Date(Date.UTC(year, month - 1, day));
    return utc.getUTCFullYear() === year && utc.getUTCMonth() === month - 1 && utc.getUTCDate() === day;
}

function checkRevisionOrder(entries, report) {
    let previous;
    for (const entry of entries) {
        const trimmed = (entry.value || '').trim();
        if (!trimmed) {
            report('revision-format', 'warning', entry.offset,
                '文件头 Revision 行不能为空；请按 "V<主版本>.<次版本>  YYYY/MM/DD  <变更摘要>" 格式填写（rule01 §3.1）。');
            continue;
        }
        if (/^V\d+(?:\.\d+)+$/i.test(trimmed)) continue;
        const match = trimmed.match(/^V(\d+(?:\.\d+)+)[ \t]+(\d{4}\/\d{2}\/\d{2})(?:[ \t]+(.*))?$/i);
        if (!match || !isValidRevisionDate(match[2])) {
            report('revision-format', 'warning', entry.offset,
                '文件头 Revision 格式应为 "V<主版本>.<次版本>  YYYY/MM/DD  <变更摘要>" 且日期需有效（rule01 §3.1）。');
            continue;
        }
        const [, version, date, summary = ''] = match;
        if (previous && previous < date) {
            report('revision-order', 'warning', entry.offset, '文件头新格式 Revision 记录按日期从新到旧排列（rule01 §3.1）。');
        }
        if (!/^0\.1(?:\.0)?$/i.test(version) && /^(?:版式\s*[:：]|仅(?:统一|整理|调整|优化)?(?:注释|排版|版式|格式)|纯(?:注释|排版|版式|格式))/.test(summary.trim())) {
            report('revision-style-only', 'hint', entry.offset, '仅注释或排版调整建议留存 Git，不单独递增文件头 Revision（rule01 §3.1）。');
        }
        previous = date;
    }
}

function checkHeaderMetadata(name, fields, options, report) {
    const projectEntries = fields.get('Project Name') || [];
    const deviceEntries = fields.get('Target Devices') || [];
    const toolEntries = fields.get('Tool Versions') || [];
    const isFilled = entry => {
        const val = (entry?.value || '').trim();
        return Boolean(val) && !HEADER_PLACEHOLDER_VALUES.test(val);
    };
    const isExampleModule = /^example_/i.test(name);
    const hasProjectName = projectEntries.some(isFilled);
    const isUnboundModule = Boolean(options?.unboundProject) || PLACEHOLDER_MODULE_NAME_RE.test(name);
    const reported = new Set();
    const warn = (entry, message) => {
        if (reported.has(entry.offset)) return;
        reported.add(entry.offset);
        report('header-unbound-metadata', 'warning', entry.offset, message);
    };
    if (!isExampleModule) {
        for (const entry of [...projectEntries, ...deviceEntries, ...toolEntries]) {
            if (isFilled(entry) && COPIED_EXAMPLE_METADATA_RE.test(entry.value)) {
                warn(entry, '新建或通用模块页头请勿套用示例中的 Project Name / Target Devices / Tool Versions（rule01 §3.1），未知或未绑定项目请留空。');
            }
        }
        if (!hasProjectName) {
            for (const entry of [...deviceEntries, ...toolEntries]) {
                if (isFilled(entry)) {
                    warn(entry, '未绑定项目（Project Name 留空）时，Target Devices / Tool Versions 应同步留空，避免误填具体器件或工具版本（rule01 §3.1 / rule00 §9）。');
                }
            }
        }
        if (isUnboundModule) {
            for (const entry of [...projectEntries, ...deviceEntries, ...toolEntries]) {
                if (isFilled(entry)) {
                    warn(entry, '占位名或未绑定项目模块页头的 Project Name / Target Devices / Tool Versions 应保持留空（rule00 §9 / rule01 §3.1）。');
                }
            }
        }
    }
}

function checkFillerComments(headerLines, commentLines, report) {
    let activeField = null;
    for (const entry of headerLines) {
        const text = entry.text;
        if (!text || /^\/{3,}$/.test(text) || /^-{5,}$/.test(text) || /^(?:参数字典|Parameter Dictionary)(?:\s|[(:：]|$)/i.test(text)) {
            activeField = null;
            continue;
        }
        const field = HEADER_FIELDS.find(f => new RegExp(`^${f}\\s*:`, 'i').test(text));
        let body = text;
        if (field) {
            activeField = field;
            body = text.slice(text.indexOf(':') + 1).trim();
        }
        const cleaned = body.replace(/^[-*•]\s+/, '').trim();
        if (!cleaned) continue;
        if (activeField === 'Additional Comments' && ADDITIONAL_COMMENTS_EMPTY_RE.test(cleaned)) {
            report('header-redundant-comment', 'warning', entry.offset,
                'Additional Comments 无额外约束时请直接留空，不为凑字数写“无/None/N/A”等占位空话（rule01 §3.2）。');
            continue;
        }
        if (FILLER_COMMENT_PATTERNS.some(pattern => pattern.test(cleaned))) {
            report('header-redundant-comment', 'warning', entry.offset,
                '文件头注释存在无信息量的套话或空话，请精简为实际职责、算式、延迟或约束说明（rule01 §3.2 / §5）。');
        }
    }
    for (const entry of commentLines) {
        const text = entry.text.trim();
        if (!text) continue;
        if (REDUNDANT_CATEGORY_TAG_RE.test(text)) {
            report('header-redundant-comment', 'warning', entry.offset,
                '行尾注释无需添加 [时钟]/[复位]/[输入]/[输出] 等重复类别标签，直接写自然中文说明（rule01 §4.1）。');
        } else if (!headerLines.includes(entry) && FILLER_COMMENT_PATTERNS.some(pattern => pattern.test(text))) {
            report('header-redundant-comment', 'warning', entry.offset,
                '注释贵精不凑字数，请移除无实际硬件信息的套话并写明用途或有效条件（rule01 §5）。');
        }
    }
}

function inspect(source, tree, tokens, result, options = {}) {
    const lineStarts = [0];
    for (let i = 0; i < source.length; i++) if (source[i] === 10) lineStarts.push(i + 1);
    const line = offset => {
        let low = 0, high = lineStarts.length;
        while (low + 1 < high) {
            const middle = (low + high) >> 1;
            if (lineStarts[middle] <= offset) low = middle; else high = middle;
        }
        return low + 1;
    };
    const raw = node => source.subarray(node.start, node.end).toString('utf8');
    const report = (code, severity, offset, message) => result.diagnostics.push({code, severity, line: line(offset), message});
    const skip = (code, offset, reason) => result.skipped.push({code, line: line(offset), reason});
    result.checked.checks.push('end-else-same-line', 'wire-decl-assign', 'reset-in-assign', 'comment-space-after-sep', 'casex-usage');
    checkStructure(source, tree, tokens, line, report);
    const comments = commentsFromTokens(source, tokens);
    const commentLines = comments.flatMap(comment => {
        let offset = comment.start;
        return comment.text.split('\n').map(text => {
            const entry = {offset, text: text.replace(/^\s*(?:\/\/|\/\*+|\*)\s?/, '').replace(/\*\/\s*$/, '').trim()};
            offset += Buffer.byteLength(text) + 1;
            return entry;
        });
    });

    const modules = nodes(tree, 'kModuleDeclaration');
    if (modules.length !== 1) {
        skip('module-scope', 0, modules.length
            ? `文件包含 ${modules.length} 个 module；本轮不猜测文件头、参数字典和分区属于哪个模块，已跳过这些检查。`
            : '未解析到 module；文件头、参数字典和分区检查不适用。');
    } else {
        const module = modules[0];
        const header = children(module).find(n => n.tag === 'kModuleHeader');
        const headerTokens = leaves(header), moduleTokens = leaves(module);
        const nameNode = directName(header) || children(header).find(n => Number.isInteger(n.start) &&
            !['module', 'macromodule', 'automatic', 'static', ';'].includes(n.tag));
        if (!nameNode || !headerTokens.length || !moduleTokens.length) {
            skip('module-name', 0, '现有 CST 未提供可识别的 module 名；未进行文件头与参数字典关联。');
        } else {
            const name = raw(nameNode), moduleStart = headerTokens[0].start;
            const headerEnd = headerTokens.at(-1).end, moduleEnd = moduleTokens.at(-1).end;
            result.checked.modules.push(name);
            const headerLines = commentLines.filter(entry => entry.offset < moduleStart);
            const fields = new Map();
            result.checked.checks.push('comment-numbered-list', 'legacy-header-scenarios');
            for (const entry of headerLines) {
                if (DEPRECATED_SECTION_RE.test(entry.text)) {
                    report('legacy-header-scenarios', 'warning', entry.offset,
                        '文件头不再使用旧版“典型应用场景与参数模板”等固定场景栏目（rule01 §3.1）；与芯片手册或协议对齐的必要说明请按需写入 Description 或 Additional Comments，无特殊事项保持留空。');
                }
                const field = HEADER_FIELDS.find(field => new RegExp(`^${field}\\s*:`, 'i').test(entry.text));
                let inlineVal = '';
                if (field) {
                    inlineVal = entry.text.slice(entry.text.indexOf(':') + 1).trim();
                    if (!fields.has(field)) fields.set(field, []);
                    fields.get(field).push({...entry, value: inlineVal});
                }
                if (
                    /^(?:\(\d+\)|\d+[.)、])[ \t]+\S/.test(entry.text) ||
                    ((field === 'Description' || field === 'Additional Comments') && /^(?:\(\d+\)|\d+[.)、])[ \t]+\S/.test(inlineVal))
                ) {
                    report('comment-numbered-list', 'warning', entry.offset,
                        '文件头注释列表项请统一使用 "- "，不写 1. / 2. / 3. / 4. 数字编号（rule01 §3.2）。');
                }
            }
            for (const entry of commentLines) {
                if (entry.offset >= moduleStart && entry.offset <= moduleEnd && DEPRECATED_SECTION_RE.test(entry.text)) {
                    report('legacy-header-scenarios', 'warning', entry.offset,
                        '注释不再保留旧版“典型应用场景”等固定场景栏目（rule01 §3.1）；与芯片手册或协议对齐的必要说明请按需写入 Description 或 Additional Comments。');
                }
            }
            result.checked.checks.push('header-fields');
            for (const field of HEADER_FIELDS) if (!fields.has(field)) {
                report('header-field-missing', 'warning', moduleStart, `文件头缺少固定字段 ${field}；字段可保持简短，允许留空的内容不要求扩写。`);
            }
            result.checked.checks.push('revision-format', 'revision-order', 'revision-style-only', 'header-unbound-metadata', 'header-redundant-comment');
            checkRevisionOrder(fields.get('Revision') || [], report);
            checkHeaderMetadata(name, fields, options, report);
            checkFillerComments(headerLines, commentLines, report);
            const identities = fields.get('Module Name') || [];
            if (identities.length === 1) {
                result.checked.checks.push('module-name');
                if (identities[0].value !== name) report('module-name-mismatch', 'error', identities[0].value ? identities[0].offset : moduleStart,
                    `Module Name 为 ${JSON.stringify(identities[0].value)}，实际 module 名为 ${name}。`);
            } else if (identities.length > 1) skip('module-name', identities[0].offset,
                '文件头存在多个 Module Name 字段，未猜测哪一个是当前模块身份。');

            result.checked.checks.push('port-wire');
            for (const port of [...nodes(header, 'kPortDeclaration'), ...nodes(module, 'kModulePortDeclaration')]) {
                const wireToken = children(port).find(n => n.tag === 'wire');
                if (wireToken) {
                    const portName = directName(port);
                    report('port-wire', 'warning', wireToken.start,
                        `端口 ${portName ? raw(portName) : ''} 声明含显式 wire；按 rule01 §3.3 保持简洁端口声明，省略 wire。`);
                }
            }

            result.checked.checks.push('section-markers', 'section-order');
            const markers = new Set();
            let lastSection = null;
            for (const comment of comments) {
                if (comment.start < headerEnd || comment.end > moduleEnd) continue;
                const sectionName = comment.text.match(/^\/\*+\s*([a-z]+)\s*\*+\/$/i)?.[1]?.toLowerCase();
                if (!sectionName) continue;
                markers.add(sectionName);
                const idx = SECTIONS.indexOf(sectionName);
                if (idx >= 0) {
                    if (lastSection && idx < lastSection.idx) {
                        report('section-order', 'warning', comment.start,
                            `固定分区 /*${sectionName}*/ 位于 /*${lastSection.name}*/ 之后；请按固定顺序排列：${SECTIONS.join(' -> ')}（rule00 §6 / rule01 §3.1）。`);
                    }
                    lastSection = {idx, name: sectionName};
                }
            }
            for (const section of SECTIONS) if (!markers.has(section)) report('section-missing', 'warning', headerEnd,
                `缺少固定 ${section} 分区标记；允许分区为空，不要求添加无用声明或长注释。`);

            result.checked.checks.push('sequential-always', 'always-ff-blocking', 'always-comb-nonblocking');
            for (const alwaysNode of nodes(module, 'kAlwaysStatement')) {
                checkSequentialAlways(source, alwaysNode, report);
            }

            const declarations = new Map(), publicNames = new Map();
            const addDeclaration = (declaration, inherited = 'parameter') => {
                const keyword = leaves(declaration)[0]?.tag;
                const kind = ['parameter', 'localparam'].includes(keyword) ? keyword : inherited;
                const type = children(declaration).find(n => n.tag === 'kParamType');
                const names = [directName(type), ...[...nodes(declaration, 'kParameterAssign'),
                    ...nodes(declaration, 'kTypeAssignment')].map(directName)].filter(Boolean);
                if (!names.length) skip('parameter-declaration', leaves(declaration)[0]?.start ?? moduleStart,
                    '未覆盖的参数 CST 声明结构，字典名称对照可能不完整。');
                for (const item of names) {
                    declarations.set(raw(item), item.start);
                    if (kind === 'parameter') publicNames.set(raw(item), item.start);
                }
                return kind;
            };
            let inherited = 'parameter';
            for (const declaration of nodes(header, 'kParamDeclaration')) inherited = addDeclaration(declaration, inherited);
            const visitBody = node => {
                if (!node || ['kModuleHeader', 'kFunctionDeclaration', 'kTaskDeclaration', 'kClassDeclaration',
                    'kGenerateRegion', 'kGenerateBlock', 'kConditionalGenerateConstruct', 'kLoopGenerateConstruct',
                    'kAlwaysStatement', 'kInitialStatement', 'kFinalStatement', 'kSeqBlock', 'kParBlock'].includes(node.tag)) return;
                if (node.tag === 'kParamDeclaration') {addDeclaration(node); return;}
                children(node).forEach(visitBody);
            };
            children(module).filter(n => n !== header).forEach(visitBody);

            const originalText = source.toString('utf8');
            const code = maskNonCode(originalText);
            const directiveMatches = [...code.matchAll(/`(include|ifdef|ifndef|elsif|else|endif)\b/g)]
                .map(match => ({kind: match[1], offset: Buffer.byteLength(originalText.slice(0, match.index))}))
                .filter(item => item.offset >= moduleStart && item.offset < moduleEnd);
            const headerDirectives = directiveMatches.filter(item => item.offset < headerEnd);
            const conditionalDirectives = directiveMatches.filter(item => item.kind !== 'include');
            const bodyIncludes = directiveMatches.filter(item => item.kind === 'include' && item.offset >= headerEnd);
            const macro = nodes(module, 'kMacroCall')[0];
            for (const inc of bodyIncludes) {
                skip('include-unexpanded', inc.offset, '`include 未展开，引用文件中的声明未纳入检查；本模块参数字典已照常核对。');
            }
            if (headerDirectives.length || conditionalDirectives.length || macro) {
                const firstOffset = headerDirectives[0]?.offset ?? conditionalDirectives[0]?.offset ?? leaves(macro)[0]?.start ?? moduleStart;
                skip('parameter-preprocessor', firstOffset,
                    '条件编译/宏/include 未展开，公开参数及字典名称对照已跳过，不能声称覆盖实际 elaboration。');
            } else {
                checkDictionary(headerLines, declarations, publicNames, result, report, skip, moduleStart);
            }
        }
    }

    // Keep only genuine comment bytes, retaining source line positions. The
    // shared WaveDrom parser must never inspect strings or executable RTL here.
    const firstModuleStart = modules.length === 1 ? leaves(children(modules[0]).find(n => n.tag === 'kModuleHeader'))[0]?.start ?? null : null;
    const firstModuleLine = firstModuleStart !== null ? line(firstModuleStart) : null;
    const commentSource = Buffer.alloc(source.length, 32);
    for (let i = 0; i < source.length; i++) if ([10, 13].includes(source[i])) commentSource[i] = source[i];
    for (const comment of comments) source.copy(commentSource, comment.start, comment.start, comment.end);
    const blocks = findAllWaveDromBlocks(commentSource.toString('utf8'));
    result.checked.waveformBlocks = blocks.length;
    result.checked.checks.push('wavedrom-json5');
    for (const block of blocks) {
        if (firstModuleLine !== null && block.startLine + 1 <= firstModuleLine) {
            result.diagnostics.push({
                code: 'header-wavedrom',
                severity: 'warning',
                line: block.startLine + 1,
                message: 'RTL 文件头注释内不绘制 WaveDrom 时序图（rule01 §3.2）；模块级接口时序图请放入组件 README.md。'
            });
        }
        if (block.error) {
            result.diagnostics.push({code: 'wavedrom-syntax', severity: 'error', line: block.startLine + 1,
                message: `WaveDrom 图块无法解析：${block.error}`});
            continue;
        }
        const visit = rows => {
            for (const row of rows || []) {
                if (Array.isArray(row)) {visit(row.slice(1)); continue;}
                if (!row || typeof row.wave !== 'string' || !/^[01xz.=]+$/.test(row.wave) || row.data === undefined) continue;
                const labels = Array.isArray(row.data) ? row.data : typeof row.data === 'string'
                    ? row.data.trim() ? row.data.trim().split(/\s+/) : [] : null;
                if (!labels) continue;
                const count = (row.wave.match(/=/g) || []).length;
                if (labels.length !== count) result.diagnostics.push({code: 'wavedrom-data-count', severity: 'warning',
                    line: block.startLine + 1, message: `WaveDrom ${row.name || '<unnamed>'} 有 ${count} 个简单数据段标记和 ${labels.length} 个 data 标签；允许省略标签，请人工核对示意意图。`});
            }
        };
        visit(block.parsed?.signal);
    }
    if (blocks.some(block => !block.error)) result.checked.checks.push('wavedrom-data-count');
}

function referencePath(refNode, raw) {
    const localRoot = children(refNode).find(n => n.tag === 'kLocalRoot');
    const base = directName(localRoot);
    if (!base) return null;
    let name = raw(base);
    for (const child of children(refNode)) {
        if (child.tag === 'kHierarchyExtension') {
            const ext = directName(child);
            if (!ext) return null;
            name += `.${raw(ext)}`;
        }
    }
    return name;
}

function lhsTargets(node, raw) {
    if (!node) return [];
    if (node.tag === 'kReference') {
        const name = referencePath(node, raw);
        return name ? [name] : [];
    }
    return children(node).flatMap(child => lhsTargets(child, raw));
}

function expandCaseLiteral(text, allowWildcard) {
    const match = text.trim().match(/^(\d+)\s*'\s*([bdho])([0-9a-fA-FxXzZ?_]+)$/i);
    if (!match) return null;
    const width = Number(match[1]);
    if (!Number.isInteger(width) || width < 1 || width > 4) return null;
    const base = match[2].toLowerCase();
    const digits = match[3].replace(/_/g, '');
    if (!digits) return null;
    if (base === 'b') {
        const bits = digits.padStart(width, '0');
        if (bits.length > width) return null;
        let values = [0];
        for (const ch of bits) {
            if (ch === '0' || ch === '1') {
                const bit = ch === '1' ? 1 : 0;
                values = values.map(v => (v << 1) | bit);
            } else if (allowWildcard && (ch === '?' || ch === 'z' || ch === 'Z')) {
                values = values.flatMap(v => [v << 1, (v << 1) | 1]);
            } else {
                return null;
            }
        }
        return {width, values};
    }
    if (/[xXzZ?]/.test(digits)) return null;
    const radix = base === 'd' ? 10 : base === 'h' ? 16 : 8;
    const value = parseInt(digits, radix);
    if (!Number.isInteger(value) || value < 0 || value >= (1 << width)) return null;
    return {width, values: [value]};
}

function hasFullCaseCoverage(caseNode, raw) {
    const itemList = children(caseNode).find(n => n.tag === 'kCaseItemList');
    const items = children(itemList);
    if (items.some(item => item.tag === 'kDefaultItem')) return true;
    const allowWildcard = children(caseNode).some(n => n.tag === 'casez' || n.tag === 'casex');
    let width = null;
    const covered = new Set();
    for (const item of items) {
        if (item.tag !== 'kCaseItem') return false;
        const exprList = children(item).find(n => n.tag === 'kExpressionList');
        const exprs = children(exprList).filter(n => n.tag === 'kExpression');
        if (!exprs.length) return false;
        for (const expr of exprs) {
            const exprLeaves = leaves(expr);
            if (!exprLeaves.length) return false;
            const parsed = expandCaseLiteral(exprLeaves.map(raw).join(''), allowWildcard);
            if (!parsed) return false;
            if (width === null) width = parsed.width;
            else if (width !== parsed.width) return false;
            for (const v of parsed.values) covered.add(v);
        }
    }
    return width !== null && covered.size === (1 << width);
}

function checkAlwaysAssignments(alwaysNode, alwaysKind, raw, report) {
    if (alwaysKind === 'always_ff') {
        const visit = (node, localVars) => {
            if (!node || ['kLoopHeader', 'kFunctionDeclaration', 'kTaskDeclaration'].includes(node.tag)) return;
            let scopeLocals = localVars;
            if (node.tag === 'kSeqBlock') {
                scopeLocals = new Set(localVars);
                const list = children(node).find(n => n.tag === 'kBlockItemStatementList');
                for (const item of children(list)) {
                    if (item.tag === 'kDataDeclaration') {
                        for (const regVar of [...nodes(item, 'kRegisterVariable'), ...nodes(item, 'kVariableDeclarationAssignment')]) {
                            const id = directName(regVar);
                            if (id) scopeLocals.add(raw(id));
                        }
                    }
                }
            }
            if (['kNetVariableAssignment', 'kAssignModifyStatement', 'kIncrementDecrementExpression'].includes(node.tag)) {
                const lp = children(node).find(n => n.tag === 'kLPValue');
                const targets = lhsTargets(lp, raw);
                const isLocalTarget = target => scopeLocals.has(target) || scopeLocals.has(target.split('.')[0]);
                if (!targets.length || targets.some(t => !isLocalTarget(t))) {
                    const loc = leaves(lp)[0]?.start ?? leaves(node)[0]?.start ?? 0;
                    report('always-ff-blocking', 'warning', loc,
                        'always_ff 时序块内存在阻塞赋值，请按 rule02 §3.1 改用非阻塞赋值 <=。');
                }
                return;
            }
            for (const child of children(node)) visit(child, scopeLocals);
        };
        visit(alwaysNode, new Set());
    } else if (alwaysKind === 'always_comb') {
        const visit = node => {
            if (!node || ['kFunctionDeclaration', 'kTaskDeclaration'].includes(node.tag)) return;
            if (node.tag === 'kNonblockingAssignmentStatement') {
                const lp = children(node).find(n => n.tag === 'kLPValue');
                const loc = leaves(lp)[0]?.start ?? leaves(node)[0]?.start ?? 0;
                report('always-comb-nonblocking', 'warning', loc,
                    'always_comb 组合块内存在非阻塞赋值 <=，请按 rule02 §3.1 改用阻塞赋值 =。');
                return;
            }
            for (const child of children(node)) visit(child);
        };
        visit(alwaysNode);
    }
}

function checkSequentialAlways(source, alwaysNode, report) {
    const raw = node => source.subarray(node.start, node.end).toString('utf8');
    const alwaysTokens = leaves(alwaysNode);
    const alwaysKind = alwaysTokens[0]?.tag;
    const alwaysStart = alwaysTokens[0]?.start ?? 0;
    checkAlwaysAssignments(alwaysNode, alwaysKind, raw, report);

    const isSeq = alwaysKind === 'always_ff' ||
        nodes(alwaysNode, 'kEventExpression').some(ev => leaves(ev).some(t => t.tag === 'posedge' || t.tag === 'negedge'));
    if (!isSeq) return;

    for (const elseBody of nodes(alwaysNode, 'kElseBody')) {
        const seqBlock = children(elseBody).find(n => n.tag === 'kSeqBlock');
        const statements = children(children(seqBlock).find(n => n.tag === 'kBlockItemStatementList'));
        if (statements.length === 1 && statements[0].tag === 'kConditionalStatement') {
            const loc = leaves(seqBlock)[0]?.start ?? alwaysStart;
            report('unflattened-else-if', 'warning', loc,
                '时序 always 块的 else begin ... end 内嵌了未平铺的 if 分支；请按 rule02 §3.1 平铺为 else if (...)。');
        }
    }

    const allAssigns = nodes(alwaysNode, 'kNonblockingAssignmentStatement');
    if (!allAssigns.length) return;

    const nonArrayRegs = [...new Set(allAssigns.flatMap(a => lhsTargets(children(a).find(n => n.tag === 'kLPValue'), raw)))]
        .filter(r => !r.endsWith('_array'));
    if (!nonArrayRegs.length) return;

    const stripParens = tokens => {
        let cur = tokens;
        while (cur.length >= 2 && cur[0] === '(' && cur.at(-1) === ')') cur = cur.slice(1, -1);
        return cur;
    };
    const isExprSelfHold = (lpNode, exprNode) => {
        const lpTokens = leaves(lpNode).map(raw);
        const exprTokens = stripParens(leaves(exprNode).map(raw));
        return lpTokens.length > 0 && lpTokens.join('') === exprTokens.join('');
    };
    const braceItems = node => {
        const inner = children(node).length === 1 && children(node)[0].tag === 'kBraceGroup' ? children(node)[0]
            : node.tag === 'kBraceGroup' ? node : null;
        if (!inner) return null;
        const rangeList = children(inner).find(n => n.tag === 'kOpenRangeList');
        return rangeList ? children(rangeList).filter(n => n.tag === 'kExpression') : null;
    };
    const assignWrites = assign => {
        const lp = children(assign).find(n => n.tag === 'kLPValue');
        const expr = children(assign).find(n => n.tag === 'kExpression');
        const lpItems = braceItems(lp);
        const exprItems = braceItems(expr);
        const writes = new Map();
        if (lpItems && exprItems && lpItems.length === exprItems.length) {
            for (let i = 0; i < lpItems.length; i++) {
                const hold = isExprSelfHold(lpItems[i], exprItems[i]);
                for (const reg of lhsTargets(lpItems[i], raw)) {
                    if (!reg.endsWith('_array')) writes.set(reg, (writes.get(reg) ?? true) && hold);
                }
            }
            return writes;
        }
        const hold = isExprSelfHold(lp, expr);
        for (const reg of lhsTargets(lp, raw)) {
            if (!reg.endsWith('_array')) writes.set(reg, hold);
        }
        return writes;
    };

    const regIndex = new Map(nonArrayRegs.map((r, i) => [r, i]));
    const regCount = nonArrayRegs.length;
    const pairCount = Math.max(0, regCount - 1);
    const DIAG_MASK = 0x111; // (U,U)=bit0, (N,N)=bit4, (H,H)=bit8

    const makeAssignSummary = assign => {
        const writes = assignWrites(assign);
        if (!writes.size) return null;
        const single = new Uint8Array(regCount).fill(1);
        const states = new Uint8Array(regCount);
        for (const [reg, hold] of writes) {
            const idx = regIndex.get(reg);
            if (idx === undefined) continue;
            const state = hold ? 2 : 1;
            states[idx] = state;
            single[idx] = 1 << state;
        }
        const pairs = new Uint16Array(pairCount);
        for (let j = 0; j < pairCount; j++) {
            pairs[j] = 1 << (states[0] * 3 + states[j + 1]);
        }
        return {single, pairs};
    };

    const branchSummaries = summaries => {
        const nonEmpty = summaries.filter(Boolean);
        if (!nonEmpty.length) return null;
        const hasImplicitEmpty = nonEmpty.length < summaries.length;
        const single = new Uint8Array(regCount);
        const pairs = new Uint16Array(pairCount);
        if (hasImplicitEmpty) {
            single.fill(1);
            pairs.fill(1);
        }
        for (const s of nonEmpty) {
            for (let i = 0; i < regCount; i++) single[i] |= s.single[i];
            for (let j = 0; j < pairCount; j++) pairs[j] |= s.pairs[j];
        }
        return {single, pairs};
    };

    const seqSummaries = (s1, s2) => {
        if (!s1) return s2;
        if (!s2) return s1;
        const single = new Uint8Array(regCount);
        for (let i = 0; i < regCount; i++) {
            const a = s1.single[i], b = s2.single[i];
            const u = (a & 1) && (b & 1) ? 1 : 0;
            const n = ((b & 2) || ((b & 1) && (a & 2))) ? 2 : 0;
            const h = ((b & 4) || ((b & 1) && (a & 4))) ? 4 : 0;
            single[i] = u | n | h;
        }
        const pairs = new Uint16Array(pairCount);
        for (let j = 0; j < pairCount; j++) {
            const m1 = s1.pairs[j], m2 = s2.pairs[j];
            if (m1 === 1) {pairs[j] = m2; continue;}
            if (m2 === 1) {pairs[j] = m1; continue;}
            let mask = 0;
            for (let a = 0; a < 9; a++) {
                if (!((m1 >> a) & 1)) continue;
                const sa1 = (a / 3) | 0, sb1 = a % 3;
                for (let b = 0; b < 9; b++) {
                    if (!((m2 >> b) & 1)) continue;
                    const sa2 = (b / 3) | 0, sb2 = b % 3;
                    const sa = sa2 === 0 ? sa1 : sa2;
                    const sb = sb2 === 0 ? sb1 : sb2;
                    mask |= 1 << (sa * 3 + sb);
                }
            }
            pairs[j] = mask;
        }
        return {single, pairs};
    };

    // Summarize branch coverage linearly per register (O(|stmt| * |regs|)) so
    // sequential if-chains never cause 2^N path explosion.
    function summarizeStmt(stmt) {
        if (!stmt || ['kEventControl', 'kBegin', 'kEnd', 'kLoopHeader', 'kFunctionDeclaration', 'kTaskDeclaration'].includes(stmt.tag)) {
            return null;
        }
        if (stmt.tag === 'kNonblockingAssignmentStatement') return makeAssignSummary(stmt);
        if (stmt.tag === 'kConditionalStatement') {
            const ifClause = children(stmt).find(n => n.tag === 'kIfClause');
            const ifBody = children(ifClause).find(n => n.tag === 'kIfBody');
            const elseClause = children(stmt).find(n => n.tag === 'kElseClause');
            const elseBody = children(elseClause).find(n => n.tag === 'kElseBody');
            return branchSummaries([summarizeStmt(ifBody), elseBody ? summarizeStmt(elseBody) : null]);
        }
        if (stmt.tag === 'kCaseStatement') {
            const itemList = children(stmt).find(n => n.tag === 'kCaseItemList');
            const arms = children(itemList)
                .filter(item => item.tag === 'kCaseItem' || item.tag === 'kDefaultItem')
                .map(item => summarizeStmt(children(item).at(-1)));
            if (!hasFullCaseCoverage(stmt, raw)) arms.push(null);
            return branchSummaries(arms);
        }
        if (stmt.tag === 'kForLoopStatement') {
            const loopChildren = children(stmt).filter(c => c.tag !== 'kLoopHeader');
            return summarizeStmt(loopChildren.at(-1));
        }
        let current = null;
        for (const child of children(stmt)) {
            current = seqSummaries(current, summarizeStmt(child));
        }
        return current;
    }

    const summary = summarizeStmt(alwaysNode);
    if (!summary) return;

    const missingHoldRegs = nonArrayRegs.filter((_, idx) => (summary.single[idx] & 1) !== 0);
    const mixedLifecycle = pairCount > 0 && summary.pairs.some(mask => (mask & ~DIAG_MASK) !== 0);

    if (missingHoldRegs.length > 0) {
        report('missing-explicit-hold', 'warning', alwaysStart,
            `时序 always 块中寄存器 ${missingHoldRegs.join(', ')} 缺少显式自保持分支（如 else ${missingHoldRegs[0]} <= ${missingHoldRegs[0]};），请按 rule02 §3.1 核对有条件更新的完整分支。`);
    }
    if (mixedLifecycle) {
        report('multi-state-always', 'warning', alwaysStart,
            `时序 always 块包含更新/保持条件不同的寄存器 (${nonArrayRegs.join(', ')})；请按 rule02 §3.1 核对生命周期及实际例外，再决定分块，不由工具改写。`);
    }
}

function checkDictionary(lines, declarations, publicNames, result, report, skip, moduleStart) {
    result.checked.checks.push('parameter-dictionary-presence');
    const headings = lines.filter(entry => /^(?:参数字典|Parameter Dictionary)(?:\s|[(:：]|$)/i.test(entry.text));
    if (!headings.length) {
        if (publicNames.size) report('parameter-dictionary-missing', 'warning', moduleStart,
            `存在公开 parameter (${[...publicNames.keys()].join(', ')})，文件头未找到参数字典；按默认契约补充调用者需要的信息。`);
        return;
    }
    if (headings.length > 1) {skip('parameter-dictionary', headings[0].offset, '存在多个参数字典标题，未猜测行与模块声明的对应。'); return;}
    const start = lines.indexOf(headings[0]);
    const table = [];
    for (const entry of lines.slice(start + 1)) {
        if (entry.text.startsWith('|')) table.push(entry);
        else if (table.length) break;
        else if (entry.text) break;
    }
    const cells = entry => splitMarkdownTableCells(entry.text.replace(/^\|/, '').replace(/\|$/, ''));
    const nameColumn = table.length ? cells(table[0]).findIndex(cell => /^(?:参数名?|Parameter(?:\s+Name)?|Name)$/i.test(cell)) : -1;
    if (nameColumn < 0 || table.length < 2) {skip('parameter-dictionary', headings[0].offset,
        '参数字典未采用可识别的 Markdown 参数名列，未把自由文字或空表伪称完成名称对照。'); return;}
    if ([...declarations.keys()].some(name => !/^[A-Za-z_$][\w$]*$/.test(name))) {
        skip('parameter-dictionary', headings[0].offset, '参数声明含 escaped 标识符，本轮只支持普通参数名，未进行字典名称对照。');
        return;
    }
    const rows = new Map();
    let incompleteRows = false;
    for (const entry of table.slice(1)) {
        const fields = cells(entry), name = (fields[nameColumn] || '').replace(/^`([^`]+)`$/, '$1');
        if (/^:?-+:?$/.test(name)) continue;
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
            incompleteRows = true;
            skip('parameter-dictionary-row', entry.offset, '参数名列不是单个普通标识符，该行未作名称对照。');
            continue;
        }
        rows.set(name, entry.offset);
    }
    result.checked.checks.push('parameter-dictionary-names');
    for (const [name, offset] of publicNames) if (!rows.has(name) && !incompleteRows) report('parameter-row-missing', 'warning', offset,
        `公开 parameter ${name} 在现有参数字典中缺少对应行。`);
    const incomplete = result.skipped.some(entry => entry.code === 'parameter-declaration');
    for (const [name, offset] of rows) if (!declarations.has(name) && !incomplete) report('parameter-row-stale', 'warning', offset,
        `参数字典中的 ${name} 未对应本模块已解析的 parameter/localparam 声明；请核对是否为旧名称。`);
}

function checkCommentsFile(file, options = {}) {
    if (typeof file !== 'string' || !path.isAbsolute(file)) throw new Error('file must be an absolute path');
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
    const source = Buffer.from(new TextDecoder('utf-8', {fatal: true}).decode(fs.readFileSync(realPath)));
    const result = {absolutePath, status: 'needs-review', diagnostics: [], checked: {modules: [], checks: [], waveformBlocks: 0},
        skipped: [], notCovered: [...NOT_COVERED], coverageNote: '只读注释自检；无诊断仅表示本轮可确定的检查未发现问题，仍需审阅合同与实际 RTL 行为。'};
    let parsed;
    try {parsed = parse(source, {readOnly: true, ...options});}
    catch (error) {
        result.skipped.push({code: 'rtl-parse', line: 1, reason: `${error.message}；未从不完整解析结果推断模块或参数。`});
        return result;
    }
    inspect(parsed.source, parsed.tree, parsed.tokens, result, options);
    result.diagnostics.sort((a, b) => a.line - b.line || a.code.localeCompare(b.code));
    result.skipped.sort((a, b) => a.line - b.line);
    result.status = result.diagnostics.length ? 'issues' : 'needs-review';
    return result;
}

module.exports = {checkCommentsFile, NOT_COVERED};
