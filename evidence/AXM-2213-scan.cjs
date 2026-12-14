'use strict';

// Run the pinned method on this PR's allowlist without ever traversing key files.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');

const [method, revision = 'worktree'] = process.argv.slice(2);
if (!method) throw new Error('Usage: node evidence/AXM-2213-scan.cjs <method-skill-directory> [revision|worktree]');
const { scan } = require(path.resolve(method, 'scan-crypto.cjs'));
const root = path.resolve(__dirname, '..');
let files = [
  'src/lib/session-cookie.js', 'src/lib/partner-keys.js', 'src/routes/partners.js',
  'test/partners.test.js', 'test/partner-auth.security.test.js',
  'evidence/AXM-2213.md', 'evidence/AXM-2213-scan.cjs',
];
if (revision !== 'worktree') {
  files = execFileSync('git', ['ls-tree', '-r', '--name-only', revision, '--', ...files], { cwd: root, encoding: 'utf8' }).trim().split('\n').filter(Boolean);
}
const contents = new Map(files.map(file => [path.join(root, file), revision === 'worktree'
  ? fs.readFileSync(path.join(root, file))
  : execFileSync('git', ['show', `${revision}:${file}`], { cwd: root })]));
const read = fs.readFileSync;
const list = fs.readdirSync;
let result;
try {
  fs.readFileSync = function(file, ...args) {
    const content = contents.get(path.resolve(String(file)));
    return content === undefined ? read.call(this, file, ...args) : content;
  };
  fs.readdirSync = function(dir, options) {
    return list.call(this, dir, options).filter(entry => {
      const full = path.join(String(dir), entry.name || entry);
      return [...contents.keys()].some(file => file === full || file.startsWith(full + path.sep));
    });
  };
  result = scan(root, { noExcerpts: true, maxPerFile: 1000 });
} finally {
  fs.readFileSync = read;
  fs.readdirSync = list;
}
result.provenance = {
  revision, observedAt: new Date().toISOString(), node: process.version,
  scannerSha256: createHash('sha256').update(read(path.resolve(method, 'scan-crypto.cjs'))).digest('hex'),
  inputSha256: Object.fromEntries(files.map(file => [file, createHash('sha256').update(contents.get(path.join(root, file))).digest('hex')])),
};
process.stdout.write(JSON.stringify(result, null, 2) + '\n');
