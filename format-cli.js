#!/usr/bin/env node
'use strict';

// Published editor CLI entry; shares the MIT Toolkit implementation in src/.
const formatter = require('./src/cli/format-cli');
if (require.main === module) process.exitCode = formatter.main();
module.exports = formatter;
