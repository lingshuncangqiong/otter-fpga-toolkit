#!/usr/bin/env node
'use strict';

const {formatFile,splitText,joinText}=require('../core/formatter');
const {capabilities: formatCapabilities}=require('../reporting/format-contract');

function capabilities() {
    return {...formatCapabilities(), modes: ['check', 'preview', 'write']};
}

function usage() {
    return [
        'Usage:',
        '  otter-rtl-coding format --check [--json] [--tab-size N] [--start-line N --end-line N] <file>',
        '  otter-rtl-coding format --preview --json [--tab-size N] [--start-line N --end-line N] <file>',
        '  otter-rtl-coding format --write [--json] [--expected-revision SHA256] [--tab-size N] [--start-line N --end-line N] <file>',
        '',
        'Preview requires --json, is read-only and returns content, diff and revision.',
        'Use --expected-revision from preview to write only if the file, target, range and tab size still match.',
        'Exit codes: 0 success, 1 check/preview found formatting required, 2 error.',
        'Line numbers are 1-based and inclusive. Alignment uses the complete module header or module/generate declaration scope, even for a selected range.'
    ].join('\n');
}

function parseArgs(argv) {
    const options = {mode: null, json: false, tabSize: 4, startLine: null, endLine: null, file: null};
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index];
        if (arg === '--check' || arg === '--preview' || arg === '--write') {
            const mode = arg.slice(2);
            if (options.mode && options.mode !== mode) throw new Error('--check, --preview and --write are mutually exclusive');
            options.mode = mode;
        } else if (arg === '--json') {
            options.json = true;
        } else if (arg === '--expected-revision') {
            const value = argv[++index];
            if (value === undefined || !/^[a-f0-9]{64}$/.test(value)) {
                throw new Error('--expected-revision requires a 64-character lowercase SHA-256 revision from preview');
            }
            options.expectedRevision = value;
        } else if (arg === '--tab-size' || arg === '--start-line' || arg === '--end-line') {
            const value = argv[++index];
            if (value === undefined || !/^\d+$/.test(value)) throw new Error(`${arg} requires a positive integer`);
            const number = Number(value);
            if (arg === '--tab-size') options.tabSize = number;
            if (arg === '--start-line') options.startLine = number;
            if (arg === '--end-line') options.endLine = number;
        } else if (arg === '--help' || arg === '-h') {
            options.help = true;
        } else if (arg.startsWith('-')) {
            throw new Error(`unknown option: ${arg}`);
        } else if (options.file) {
            throw new Error('only one RTL file can be formatted per invocation');
        } else {
            options.file = arg;
        }
    }
    if (options.help) return options;
    if (!options.mode) throw new Error('choose exactly one mode: --check, --preview or --write');
    if (options.mode === 'preview' && !options.json) throw new Error('--preview requires --json');
    if (options.expectedRevision !== undefined && options.mode !== 'write') {
        throw new Error('--expected-revision is only supported with --write');
    }
    if (!options.file) throw new Error('missing RTL file path');
    if (options.tabSize < 1 || options.tabSize > 16) throw new Error('--tab-size must be within 1..16');
    if (options.startLine !== null && options.startLine < 1) throw new Error('--start-line must be at least 1');
    if (options.endLine !== null && options.endLine < 1) throw new Error('--end-line must be at least 1');
    if (options.startLine !== null && options.endLine !== null && options.startLine > options.endLine) {
        throw new Error('--start-line cannot be greater than --end-line');
    }
    return options;
}

function main(argv = process.argv.slice(2), io = {stdout: process.stdout, stderr: process.stderr}) {
    const stdout = io.stdout || process.stdout;
    const stderr = io.stderr || process.stderr;
    try {
        const options = parseArgs(argv);
        if (options.help) {
            stdout.write(options.json ? `${JSON.stringify(capabilities())}\n` : `${usage()}\n`);
            return 0;
        }
        const result = formatFile(options.file, {...options, includePreview: options.mode === 'preview'});
        const formattingRequired = options.mode !== 'write' && result.changed;
        const action = options.mode === 'write' && result.changed ? 'formatted' : 'unchanged';
        if (options.json) {
            stdout.write(`${JSON.stringify({
                ...capabilities(),
                ok: !formattingRequired,
                status: formattingRequired ? 'formatting-required' : action,
                mode: options.mode,
                file: result.absolutePath,
                changed: result.changed,
                changedLines: result.changedLines,
                skipped: result.skipped,
                wrote: options.mode === 'write' && result.changed,
                ...(options.mode === 'preview' ? {content: result.content, diff: result.diff, revision: result.revision} : {})
            })}\n`);
            return formattingRequired ? 1 : 0;
        }
        if (result.skipped.length) stderr.write(`WARN preserved ${result.skipped.length} unsupported declarations\n`);
        if (options.mode === 'check' && result.changed) {
            stderr.write(`FAIL formatting required: ${result.absolutePath} (${result.changedLines.length} lines)\n`);
            return 1;
        }
        stdout.write(`PASS ${action}: ${result.absolutePath}\n`);
        return 0;
    } catch (error) {
        if (argv.includes('--json')) {
            stdout.write(`${JSON.stringify({...capabilities(), ok: false, status: 'error', error: error.message})}\n`);
        } else {
            stderr.write(`ERROR ${error.message}\n${usage()}\n`);
        }
        return 2;
    }
}

if (require.main === module) process.exitCode = main();

module.exports = {capabilities, formatFile, joinText, main, parseArgs, splitText, usage};
