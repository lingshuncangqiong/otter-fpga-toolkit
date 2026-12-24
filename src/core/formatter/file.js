'use strict';

const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {splitText,joinText}=require('./text');
const {format:formatLineRange}=require('./cst-runtime');

function formatFile(filePath, options = {}) {
    const absolutePath = path.resolve(filePath);
    if (!/\.(v|sv|vh|svh)$/i.test(absolutePath)) throw new Error('only .v/.sv/.vh/.svh files are supported');
    if (!fs.existsSync(absolutePath) || !fs.statSync(absolutePath).isFile()) throw new Error(`file not found: ${absolutePath}`);

    const realPath = fs.realpathSync(absolutePath);
    if (options.projectRoot) {
        const relative = path.relative(fs.realpathSync(options.projectRoot), realPath);
        if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            throw new Error('file must stay inside the selected project');
        }
    }
    const stat = fs.statSync(realPath);
    const bytes = fs.readFileSync(realPath);
    const original = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
    const bom = original.startsWith('\uFEFF') ? '\uFEFF' : '';
    const {lines, endings} = splitText(original.slice(bom.length));
    const first = options.startLine == null ? 0 : options.startLine - 1;
    const last = options.endLine == null ? lines.length - 1 : options.endLine - 1;
    if (!Number.isInteger(first) || !Number.isInteger(last) || first < 0 || last < first) {
        throw new Error('invalid 1-based inclusive line range');
    }
    if (first >= lines.length || last >= lines.length) throw new Error(`line range exceeds file length ${lines.length}`);
    // 瞬时输入版本同时绑定目标、范围和排版参数，不保存台账。
    const revision = createHash('sha256').update(JSON.stringify([realPath, first, last, options.tabSize ?? 4]))
        .update(bytes).digest('hex');
    if (options.expectedRevision !== undefined && options.expectedRevision !== revision) {
        throw new Error('file or formatting inputs changed; read/check/preview again');
    }

    const result = formatLineRange(lines, options.tabSize, first, last, options);
    const formatted = bom + joinText(result.lines, endings);
    if (options.mode === 'write' && formatted !== original) {
        // 解析期间也可能被外部编辑器修改；用已打开的文件核对再写，不先截断。
        const fd = fs.openSync(realPath, fs.constants.O_RDWR | (fs.constants.O_NOFOLLOW || 0));
        let writeAttempted = false;
        try {
            const current = fs.fstatSync(fd);
            if (fs.realpathSync(absolutePath) !== realPath || current.dev !== stat.dev || current.ino !== stat.ino ||
                !fs.readFileSync(fd).equals(bytes)) throw new Error('file changed during formatting; read/check/preview again');
            const output = Buffer.from(formatted, 'utf8');
            let offset = 0;
            while (offset < output.length) {
                writeAttempted = true;
                const written = fs.writeSync(fd, output, offset, output.length - offset, offset);
                if (!written) throw new Error('file write made no progress');
                offset += written;
            }
            fs.ftruncateSync(fd, output.length);
        } catch (error) {
            // I/O failures after the first write may leave a partial file; never claim no write.
            if (writeAttempted) error.writeStatus = 'unknown';
            throw error;
        } finally {
            try {fs.closeSync(fd);} catch (error) {
                if (writeAttempted) error.writeStatus = 'unknown';
                throw error;
            }
        }
    }
    return {absolutePath, changedLines: result.changes.map(change => change.line + 1), changed: formatted !== original,
        skipped: result.skipped || [], ...(options.includePreview ? {
            revision,
            diff: result.changes.map(change => ({line: change.line + 1, before: lines[change.line], after: change.text})),
            ...(options.mode === 'preview' ? {content: formatted} : {})
        } : {})};
}


module.exports={formatFile};
