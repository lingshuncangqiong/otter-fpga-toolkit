'use strict';

const {format: formatLineRange} = require('./cst-runtime');
const {splitText, joinText} = require('./text');
const {formatFile} = require('./file');

// lines 使用零起始闭区间；整份输入参与列宽/解析，changes 只包含范围内改动。
function formatText(text, options = {}) {
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    const {lines, endings} = splitText(text.slice(bom.length));
    const result = formatLineRange(lines, options.tabSize, options.first, options.last, options);
    return {...result, content: bom + joinText(result.lines, endings)};
}

module.exports = {formatLineRange, formatText, formatFile, splitText, joinText};
