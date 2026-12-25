import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cursorModels } from '../src/server/adapters/cursor.ts';
import { modelTier } from '../src/server/model-selection.ts';
const model = (id: string) => ({ id, label: id, efforts: [] });

test('Gemini API model profiles retain their tiers', () => {
  for (const [id, tier] of [
    ['gemini-2.5-pro', 'strong'],
    ['gemini-3-pro-preview', 'strong'],
    ['gemini-2.5-flash', 'light'],
    ['gemini-3.1-flash-lite', 'light'],
    ['gemini-4-argon', 'strong'],
    ['google/gemini-4-argon', 'strong'],
    ['gemini-4-carbon', 'strong'],
    ['google/gemini-4-carbon', 'strong'],
    ['gemini-4-neon', 'strong'],
    ['google/gemini-4-neon', 'strong'],
    // Google's default general-purpose model, not a flagship.
    ['gemini-4-hydrogen', 'standard'],
    ['google/gemini-4-hydrogen', 'standard'],
    // An element name PugPort has not been told about stays conservative.
    ['gemini-4-krypton', 'standard'],
    ['auto', 'standard'],
  ])
    assert.equal(modelTier(model(id!), 'pi'), tier);
});

test('in a subscription the general-purpose Gemini models do the light work, and Cursor lists none as small by its name', () => {
  for (const provider of ['antigravity', 'cursor'] as const) {
    assert.equal(modelTier(model('gemini-4-hydrogen'), provider), 'light');
    assert.equal(modelTier(model('gemini-helium'), provider), 'light');
    assert.equal(modelTier(model('gemini-4-neon'), provider), 'strong');
  }
  const [neon, flash] = cursorModels('gemini-4-neon - Gemini Neon\ngemini-3.5-flash - Gemini Flash');
  assert.deepEqual([modelTier(neon!, 'cursor'), modelTier(flash!, 'cursor')], ['strong', 'light']);
});
