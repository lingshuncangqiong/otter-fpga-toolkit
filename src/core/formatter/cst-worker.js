'use strict';
const {parentPort, workerData} = require('node:worker_threads');
const {formatLineRange} = require('./index');

try {
    parentPort.postMessage({result: formatLineRange(
        workerData.lines, workerData.tabSize, workerData.first, workerData.last, workerData.options
    )});
} catch (error) {
    parentPort.postMessage({error: error.message});
}
