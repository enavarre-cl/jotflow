import { test } from 'node:test';
import assert from 'node:assert';
import * as fs from 'node:fs';
import * as path from 'node:path';

// A repository's `.vscode/settings.json` is untrusted input, and VS Code only filters it according to
// what package.json declares. These tests pin those declarations: dropping one reopens the hole silently.
interface Manifest {
  capabilities: { untrustedWorkspaces: { restrictedConfigurations?: string[] } };
  contributes: { configuration: { properties: Record<string, { scope?: string }> }[] };
}
const manifest = JSON.parse(
  fs.readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8')
) as Manifest;
const settings = Object.assign({}, ...manifest.contributes.configuration.map((c) => c.properties)) as Record<string, { scope?: string }>;

test('backend URLs can never come from a workspace (they decide where the API key goes)', () => {
  const urls = Object.keys(settings).filter((k) => /baseUrl$/i.test(k));
  assert.ok(urls.includes('jotflow.openrouter.baseUrl') && urls.includes('jotflow.ollama.baseUrl'));
  for (const k of urls) assert.equal(settings[k].scope, 'machine', k);
});

test('settings naming a binary or a path to load are ignored until the workspace is trusted', () => {
  const restricted = manifest.capabilities.untrustedWorkspaces.restrictedConfigurations ?? [];
  for (const k of ['jotflow.tts.piperPath', 'jotflow.tts.piperModel', 'jotflow.ollama.modelsPath']) {
    assert.ok(settings[k], `${k} is a declared setting`);
    assert.ok(restricted.includes(k), k);
  }
});
