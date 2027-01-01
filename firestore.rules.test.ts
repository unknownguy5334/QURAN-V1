import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Static invariant verification for firestore.rules & firebase-blueprint.json.
 * (Live emulator rule testing requires `@firebase/rules-unit-testing` + Firestore Emulator.)
 */
const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
const blueprintPath = path.resolve(process.cwd(), 'firebase-blueprint.json');

test('firestore.rules enforces version 2, default-deny, verified writes, and strict collection guards', () => {
  const rules = fs.readFileSync(rulesPath, 'utf8');
  assert.match(rules, /rules_version\s*=\s*'2';/);
  assert.match(rules, /match\s+\/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);
  assert.match(rules, /request\.auth\.token\.email_verified == true/);
  assert.match(rules, /match\s+\/users\/\{uid\}\/tiktokAccounts\/\{accountId\}/);
  assert.match(rules, /match\s+\/users\/\{uid\}\/usageHistory\/\{entryId\}/);
  assert.match(rules, /match\s+\/users\/\{uid\}\/batchSessions\/\{sessionId\}/);
  assert.match(rules, /match\s+\/users\/\{uid\}\/settings\/\{settingId\}/);
  assert.match(rules, /data\.sealedToken\.size\(\) <= 8192/);
  assert.match(rules, /incoming\(\)\.ownerId == existing\(\)\.ownerId/);
  assert.match(rules, /incoming\(\)\.createdAt == existing\(\)\.createdAt/);
  assert.match(rules, /data\.surah >= 1 && data\.surah <= 114/);
  assert.match(rules, /data\.ayahStart >= 1 && data\.ayahStart <= 286/);
  assert.match(rules, /data\.ayahEnd >= 1 && data\.ayahEnd <= 286/);
  assert.match(rules, /isValidBoundedStringList\(data\.reciterIdsUsed, 24\)/);
  assert.match(rules, /isValidBoundedStringList\(data\.passageKeysUsed, 24\)/);
  assert.match(rules, /isValidItemsSummary\(data\.itemsSummary\)/);
  assert.match(rules, /resource\.data\.ownerId == uid/);
});

test('firebase-blueprint.json declares all 4 Daily Batch entities and paths', () => {
  const blueprint = JSON.parse(fs.readFileSync(blueprintPath, 'utf8'));
  assert.ok(blueprint.entities.TikTokAccount);
  assert.ok(blueprint.entities.UsageHistoryEntry);
  assert.ok(blueprint.entities.BatchSession);
  assert.ok(blueprint.entities.DailyBatchSettings);
  assert.ok(blueprint.firestore['/users/{uid}/tiktokAccounts/{accountId}']);
  assert.ok(blueprint.firestore['/users/{uid}/usageHistory/{entryId}']);
  assert.ok(blueprint.firestore['/users/{uid}/batchSessions/{sessionId}']);
  assert.ok(blueprint.firestore['/users/{uid}/settings/{settingId}']);
});
