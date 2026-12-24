'use strict';

// 仅模拟 token 校验的负路径；解析仍调用真实 Verible，不产生接受基准。
const layout = require('../../../src/core/formatter/cst-layout');
const tokenSignature = layout.tokenSignature;
let count = 0;
layout.tokenSignature = parsed => [...tokenSignature(parsed), [`forced-token-drift-${++count}`]];
