'use strict';

// 仅用于独立进程测试：编辑器加载或旧 Module._load 屏蔽技巧都应立即失败。
const Module = require('node:module');
const original = Module._load;
const guard = function(request, parent, isMain) {
    if (request === 'vscode') throw new Error('Core must not load vscode');
    const resolved = Module._resolveFilename(request, parent, isMain);
    if (typeof resolved === 'string' && /[\\/]editors[\\/]/.test(resolved)) {
        throw new Error('Core must not load editor adapters');
    }
    return original.call(this, request, parent, isMain);
};
Object.defineProperty(Module, '_load', {value: guard, writable: false, configurable: false});
