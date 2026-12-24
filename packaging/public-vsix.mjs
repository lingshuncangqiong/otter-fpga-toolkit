export const VSIX_PLATFORMS = ['linux-x64', 'win32-x64'];

// Canonical whitelist of public open-source files bundled into the Marketplace VSIX.
// Only self-contained editor, shared RTL/formatter/WaveDrom/checker cores, and vendored parsers are included.
export const PUBLIC_VSIX_ENTRIES = [
    'src/core/formatter',
    'src/core/rtl',
    'src/core/eda-compat',
    'src/core/naming',
    'src/core/comments',
    'src/core/waveform/wavedrom-parser.js',
    'src/core/waveform/wavedrom-service.js',
    'src/cli/format-cli.js',
    'src/reporting',
    'src/LICENSE',
    'format-cli.js',
    'editors/vscode',
    'vendor/wavedrom',
    'vendor/verible/LICENSE.txt'
];

export const PUBLIC_EDITOR_ROOT_FILES = [
    ['editors/vscode/LICENSE', 'LICENSE'],
    ['editors/vscode/README.md', 'README.md'],
    ['editors/vscode/CHANGELOG.md', 'CHANGELOG.md'],
    ['editors/vscode/THIRD_PARTY_NOTICES.md', 'THIRD_PARTY_NOTICES.md']
];

export const PUBLIC_EDITOR_STRIP_FROM_SUBDIR = [
    'package.json',
    '.vscodeignore',
    'README.md',
    'CHANGELOG.md',
    'LICENSE',
    'THIRD_PARTY_NOTICES.md'
];

// Additional files included when exporting the standalone public GitHub mirror repo.
export const PUBLIC_REPO_EXTRA_ENTRIES = [
    'packaging/public-vsix.mjs',
    'scripts/package.mjs',
    'scripts/native-command.mjs',
    'scripts/owned-output.cjs',
    'scripts/vsix-version.mjs',
    'scripts/test-vscode.mjs',
    'tests/helpers/vsix-archive.cjs',
    'tests/fixtures/formatter',
    'tests/vscode',
    'tests/cli/format-cli.test.js',
    'tests/core/cst-formatter.test.js',
    'tests/core/eda-compat.test.js',
    'tests/core/formatter-contract.test.js',
    'tests/core/header-parameters.test.js',
    'tests/core/include-resolver.test.js',
    'tests/core/instance-format.test.js',
    'tests/core/instantiate.test.js',
    'tests/core/naming.test.js',
    'tests/core/parameter-table.test.js',
    'tests/core/rtl-parser.test.js',
    'tests/core/vendor-metadata.test.js',
    'tests/core/wavedrom.test.js'
];
