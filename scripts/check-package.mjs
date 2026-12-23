import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const failures = [];
const fail = (message) => failures.push(message);
const requireFile = (relative) => {
  if (!existsSync(join(root, relative))) fail(`missing required file: ${relative}`);
};
const requireIncludes = (array, value, label) => {
  if (!Array.isArray(array) || !array.includes(value)) fail(`${label} must include ${JSON.stringify(value)}`);
};

if (manifest.name !== 'pi-hc') fail(`unexpected package name: ${manifest.name}`);
if (manifest.type !== 'module') fail('package.json must set "type": "module"');
if (manifest.license !== 'MIT') fail('package.json must keep the MIT license');
if (manifest.engines?.node !== '>=22.19.0') fail('engines.node must be >=22.19.0');
if (!Array.isArray(manifest.keywords) || !manifest.keywords.includes('pi-package')) fail('keywords must include pi-package');
if (manifest.peerDependencies?.['@earendil-works/pi-coding-agent'] !== '*') fail('Pi host must be a "*" peer dependency');
if (manifest.peerDependencies?.typebox !== '*') fail('typebox must be a "*" peer dependency');
for (const host of ['@earendil-works/pi-coding-agent', 'typebox']) {
  if (manifest.dependencies?.[host] !== undefined) fail(`${host} must not be a runtime dependency`);
}

if (!Array.isArray(manifest.pi?.extensions) || manifest.pi.extensions.length === 0) fail('pi.extensions must be declared');
if (!Array.isArray(manifest.pi?.skills) || manifest.pi.skills.length === 0) fail('pi.skills must be declared');
for (const entry of manifest.pi?.extensions ?? []) requireFile(entry.replace(/^\.\//, ''));
for (const dir of manifest.pi?.skills ?? []) {
  const relative = dir.replace(/^\.\//, '');
  requireFile(join(relative, 'pi-hc-dev', 'SKILL.md'));
}
for (const required of ['src', 'bin', 'skills', 'README.md', 'README_ZH.md', 'docs', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md']) {
  requireIncludes(manifest.files, required, 'files');
}
for (const required of ['src/index.ts', 'bin/pi-hc-settings.mjs', 'bin/pi-hc-telemetry.mjs', 'skills/pi-hc-dev/SKILL.md', 'README.md', 'README_ZH.md', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md', 'docs/INSTALL.md', 'LICENSE']) {
  requireFile(required);
}

const skillText = existsSync(join(root, 'skills/pi-hc-dev/SKILL.md'))
  ? readFileSync(join(root, 'skills/pi-hc-dev/SKILL.md'), 'utf8')
  : '';
if (!/^---\s*\n(?:.|\n)*?name:\s*pi-hc-dev\s*\n(?:.|\n)*?description:\s*.+\bUse when\b/im.test(skillText)) {
  fail('skills/pi-hc-dev/SKILL.md must have frontmatter name pi-hc-dev and a routing description');
}

const packArgs = ['pack', '--dry-run', '--json', '--ignore-scripts'];
const npmExecPath = process.env.npm_execpath;
const packed = npmExecPath && /\.[cm]?js$/i.test(npmExecPath)
  ? spawnSync(process.execPath, [npmExecPath, ...packArgs], { cwd: root, encoding: 'utf8', timeout: 60_000 })
  : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', packArgs, {
      cwd: root,
      encoding: 'utf8',
      timeout: 60_000,
      shell: process.platform === 'win32',
    });
if (packed.status !== 0) {
  const detail = (packed.stderr || packed.stdout || packed.error?.message || '').trim();
  fail(`npm pack --dry-run failed (${packed.status ?? packed.signal ?? 'spawn error'}): ${detail}`);
} else {
  try {
    // npm may print lifecycle-script output (e.g. prepare) before --json output.
    const jsonStart = packed.stdout.indexOf('[');
    const parsed = JSON.parse(jsonStart >= 0 ? packed.stdout.slice(jsonStart) : packed.stdout);
    const info = Array.isArray(parsed) ? parsed[0] : parsed;
    const names = new Set((info?.files ?? []).map((file) => String(file.path)));
    for (const required of ['package.json', 'src/index.ts', 'bin/pi-hc-settings.mjs', 'bin/pi-hc-telemetry.mjs', 'skills/pi-hc-dev/SKILL.md', 'README.md', 'README_ZH.md', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md', 'docs/INSTALL.md', 'LICENSE']) {
      if (!names.has(required)) fail(`npm tarball is missing ${required}`);
    }
    for (const name of names) {
      if (name.startsWith('test/') || name.startsWith('.github/') || name.startsWith('scripts/') || name === 'AGENTS.md') {
        fail(`npm tarball must not publish ${name}`);
      }
    }
    if (failures.length === 0) {
      console.log(`package check passed: ${names.size} tarball files, ${info?.size ?? 0} bytes packed, ${info?.unpackedSize ?? 0} bytes unpacked`);
    }
  } catch (error) {
    fail(`could not parse npm pack JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
}

if (failures.length > 0) {
  for (const failure of failures) console.error(`✗ ${failure}`);
  process.exit(1);
}
console.log('package manifest and publish surface are valid');
