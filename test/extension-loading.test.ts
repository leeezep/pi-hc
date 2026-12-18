/** Packaging contract: Pi's real resource loader resolves `pi.extensions` from package.json
 *  and imports the TypeScript entry point without errors. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultResourceLoader, SettingsManager } from '@earendil-works/pi-coding-agent';
import { withCleanup } from './test-utils.ts';

test('Pi loads the extension from the package manifest', withCleanup(async (cleanup) => {
  const packageDir = fileURLToPath(new URL('../', import.meta.url));
  const agentDir = cleanup.tempDir('loader').path;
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
}));
