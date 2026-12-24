'use strict';

const fs = require('node:fs');
const path = require('node:path');

const below = (boundary, target) => {
    const relative = path.relative(boundary, target);
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
};

// Check the actual target and every existing ancestor before recursive cleanup.
// The selected boundary itself may be a junction; descendants may not redirect elsewhere.
function removeOwnedDirectory(directory, boundary, options = {}) {
    if (!path.isAbsolute(directory) || !path.isAbsolute(boundary)) throw new Error('cleanup requires absolute paths');
    const target = path.resolve(directory), selected = path.resolve(boundary);
    const actualBoundary = fs.realpathSync(selected);
    const {prefix, ...removeOptions} = options;
    if (prefix && !path.basename(target).startsWith(prefix)) throw new Error(`unexpected cleanup name: ${target}`);
    if (!below(selected, target)) throw new Error(`cleanup target must be below its boundary: ${target}`);
    for (let ancestor = target; path.relative(selected, ancestor) !== ''; ancestor = path.dirname(ancestor)) {
        try {
            if (fs.lstatSync(ancestor).isSymbolicLink() || !below(actualBoundary, fs.realpathSync(ancestor))) {
                throw new Error(`cleanup target is redirected: ${ancestor}`);
            }
        } catch (error) {
            if (error.code !== 'ENOENT') throw error;
        }
    }
    fs.rmSync(target, {recursive: true, force: true, ...removeOptions});
}

module.exports = {removeOwnedDirectory};
