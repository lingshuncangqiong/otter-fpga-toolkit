// Test packages sort above the published x.y.z and below the next release.
// The suffix is local time so a later build installs over an earlier one.
export function testPackageVersion(version, date = new Date()) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version));
    if (!match) {
        throw new Error(`published extension version must stay x.y.z until release: ${version}`);
    }
    const stamp = [date.getFullYear(), date.getMonth() + 1, date.getDate(), date.getHours(), date.getMinutes(), date.getSeconds()]
        .map((part, index) => index === 0 ? String(part) : String(part).padStart(2, '0'))
        .join('');
    return `${match[1]}.${match[2]}.${Number(match[3]) + 1}-dev.${stamp}`;
}
