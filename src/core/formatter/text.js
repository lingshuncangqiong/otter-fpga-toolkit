'use strict';

function splitText(text) {
    const lines = [];
    const endings = [];
    const newline = /\r\n|\n|\r/g;
    let start = 0;
    let match;
    while ((match = newline.exec(text)) !== null) {
        lines.push(text.slice(start, match.index));
        endings.push(match[0]);
        start = match.index + match[0].length;
    }
    lines.push(text.slice(start));
    return {lines, endings};
}

function joinText(lines, endings) {
    let text = '';
    for (let index = 0; index < lines.length; index++) {
        text += lines[index];
        if (index < endings.length) text += endings[index];
    }
    return text;
}


module.exports={splitText,joinText};
