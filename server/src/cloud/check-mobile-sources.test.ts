import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { check, declaredTypes, listedPaths } from '../../../scripts/check-mobile-sources.ts';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

test('every Mac file the iPhone target uses is in mobile/project.yml', () => {
  execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'scripts/check-mobile-sources.ts')], { cwd: root, stdio: 'pipe' });
});

test('a shared file that names a type from an unlisted file is a problem; a listed one, a nested type and prose are not', () => {
  const files = new Map([
    ['wire.swift', 'struct Req { var chips: [Chip]? ; // a Nested\n let s = "Other" }'],
    ['chips.swift', 'struct Chip {}\nenum Holder {\n    struct Nested {}\n}'],
    ['other.swift', 'struct Other {}'],
  ]);
  const r = check(files, new Set(['wire.swift']), new Set(['wire.swift']));
  assert.deepEqual(r.problems, [['wire.swift', 'Chip', 'chips.swift']]);
  assert.deepEqual(check(files, new Set(['wire.swift', 'chips.swift']), new Set(['wire.swift', 'chips.swift'])).problems, []);
  assert.deepEqual(declaredTypes(files.get('chips.swift')!), ['Chip', 'Holder']);
  assert.deepEqual(listedPaths('sources:\n  - path: Sources\n  - path: ../mac/x.swift\n    group: Shared'), ['Sources', '../mac/x.swift']);
});
