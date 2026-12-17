/** Host/package contract (pi-fabric style): manifest, public Pi surface, skill discovery and upgrade baseline. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DefaultResourceLoader,
  SettingsManager,
  VERSION,
  getAgentDir,
  loadSkillsFromDir,
} from '@earendil-works/pi-coding-agent';

const packageDir = fileURLToPath(new URL('../', import.meta.url));
const MIN_PI_VERSION = [1, 10, 0];

interface PackageManifest {
  name?: unknown;
  type?: unknown;
  license?: unknown;
  keywords?: unknown;
  engines?: { node?: unknown };
  pi?: { extensions?: unknown; skills?: unknown };
  files?: unknown;
  peerDependencies?: Record<string, unknown>;
  dependencies?: Record<string, unknown>;
  devDependencies?: Record<string, unknown>;
}

function parseVersion(value: string): number[] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareVersion(a: number[], b: number[]): number {
  for (let index = 0; index < 3; index += 1) {
    const diff = (a[index] ?? 0) - (b[index] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

test('manifest keeps Pi package contract: TS entry, skills, host peers, Node >=22.19 and publish files', () => {
  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
  assert.equal(manifest.name, 'pi-hc');
  assert.equal(manifest.type, 'module');
  assert.equal(manifest.license, 'MIT');
  assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.includes('pi-package'));
  assert.equal(manifest.engines?.node, '>=22.19.0');
  assert.deepEqual(manifest.pi?.extensions, ['./src/index.ts']);
  assert.ok(statSync(join(packageDir, 'src/index.ts')).isFile());
  assert.deepEqual(manifest.pi?.skills, ['./skills']);
  assert.ok(statSync(join(packageDir, 'skills/pi-hc-dev/SKILL.md')).isFile());
  assert.ok(Array.isArray(manifest.files));
  for (const required of ['src', 'skills', 'README.md', 'README_ZH.md', 'docs', 'CHANGELOG.md', 'THIRD_PARTY_NOTICES.md']) {
    assert.ok(manifest.files.includes(required), `files must publish ${required}`);
  }

  assert.equal(manifest.peerDependencies?.['@earendil-works/pi-coding-agent'], '*');
  assert.equal(manifest.peerDependencies?.typebox, '*');
  assert.equal(manifest.dependencies?.['@earendil-works/pi-coding-agent'], undefined);
  assert.equal(manifest.dependencies?.typebox, undefined);
  assert.ok(manifest.dependencies?.['@johnnywu/pi-agent-profiles']);
  assert.ok(String(manifest.devDependencies?.['@earendil-works/pi-coding-agent']).startsWith('^1.10.0'));
});

test('installed Pi host satisfies the tested baseline and exposes the public APIs used by pi-hc', () => {
  const parsed = parseVersion(VERSION);
  assert.ok(parsed, `Pi VERSION must be semver; got ${VERSION}`);
  assert.ok(compareVersion(parsed, MIN_PI_VERSION) >= 0, `Pi ${VERSION} is older than 1.10.0`);
  assert.equal(typeof DefaultResourceLoader, 'function');
  assert.equal(typeof SettingsManager, 'function');
  assert.equal(typeof getAgentDir, 'function');
  assert.equal(typeof loadSkillsFromDir, 'function');
  assert.equal(typeof getAgentDir(), 'string');
});

test('package skill is discoverable by Pi built-in skill loader with a routing description', () => {
  const result = loadSkillsFromDir({ dir: join(packageDir, 'skills'), source: 'pi-hc' });
  assert.deepEqual(result.diagnostics, []);
  const skill = result.skills.find((item) => item.name === 'pi-hc-dev');
  assert.ok(skill, 'pi-hc-dev skill must load');
  assert.match(skill.description, /Use when/i);
  assert.equal(skill.disableModelInvocation, false);
});

test('upgrade contract: real resource loader resolves the manifest entry point', async () => {
  const agentDir = join(process.env.PI_HC_TEST_TEMP_ROOT ?? packageDir, 'host-compat-loader');
  const loader = new DefaultResourceLoader({
    cwd: agentDir,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
    additionalExtensionPaths: [packageDir],
    noExtensions: true,
  });
  await loader.reload();
  const { extensions, errors } = loader.getExtensions();
  assert.deepEqual(errors, []);
  assert.deepEqual(extensions.map(({ path }) => path), [join(packageDir, 'src/index.ts')]);
});
