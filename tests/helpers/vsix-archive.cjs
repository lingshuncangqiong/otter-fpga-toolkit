'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {inflateRawSync} = require('node:zlib');

// Small VSCE archives (no ZIP64): check central/local headers and decoded sizes.
function readArchive(file) {
    const zip = fs.readFileSync(file);
    const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
    assert.ok(end >= 0, 'ZIP end of central directory');
    const count = zip.readUInt16LE(end + 10), entries = new Map();
    let offset = zip.readUInt32LE(end + 16);
    for (let index = 0; index < count; index++) {
        assert.equal(zip.readUInt32LE(offset), 0x02014b50);
        const nameSize = zip.readUInt16LE(offset + 28);
        const name = zip.subarray(offset + 46, offset + 46 + nameSize).toString('utf8');
        const method = zip.readUInt16LE(offset + 10), size = zip.readUInt32LE(offset + 20);
        const local = zip.readUInt32LE(offset + 42);
        assert.equal(zip.readUInt32LE(local), 0x04034b50);
        const start = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
        const compressed = zip.subarray(start, start + size);
        assert.ok(method === 0 || method === 8);
        const content = method === 8 ? inflateRawSync(compressed) : compressed;
        assert.equal(content.length, zip.readUInt32LE(offset + 24), name);
        assert.ok(!entries.has(name), name);
        entries.set(name, {content, mode: zip.readUInt32LE(offset + 38) >>> 16});
        offset += 46 + nameSize + zip.readUInt16LE(offset + 30) + zip.readUInt16LE(offset + 32);
    }
    return entries;
}

function extractArchive(file, directory) {
    const root = fs.realpathSync(directory), entries = readArchive(file);
    for (const [name, entry] of entries) {
        const output = path.resolve(root, name), relative = path.relative(root, output);
        assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), name);
        assert.notEqual(entry.mode & 0o170000, 0o120000, `linked archive entry: ${name}`);
        if (name.endsWith('/')) fs.mkdirSync(output, {recursive: true});
        else {
            fs.mkdirSync(path.dirname(output), {recursive: true});
            fs.writeFileSync(output, entry.content, {mode: entry.mode & 0o777});
        }
    }
    return entries;
}

module.exports = {readArchive, extractArchive};
