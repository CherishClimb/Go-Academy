import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CURRICULUM_UNITS_CATALOG,
  inferPillarsFromTags,
  puzzleMatchesCurriculumUnit,
  suggestCurriculumUnits,
} from '../src/lib/curriculumTagMap.ts';

test('curriculum catalog covers all 25 units (5 levels x 5 pillars)', () => {
  assert.equal(CURRICULUM_UNITS_CATALOG.length, 25);
  const ids = new Set(CURRICULUM_UNITS_CATALOG.map((u) => u.id));
  assert.equal(ids.size, 25);
});

test('suggestCurriculumUnits maps levels + stage/topics to exact 5x5 matrix units', () => {
  const units = suggestCurriculumUnits(['8k-4k', '3k-1k'], '中盘', ['死活']);
  const ids = units.map((u) => u.id);
  assert.deepEqual(ids, ['intermediate-tsumego', 'advanced-tsumego']);

  const openingUnits = suggestCurriculumUnits(['15k-9k'], '布局', ['定式']);
  assert.deepEqual(
    openingUnits.map((u) => u.id),
    ['elementary-opening']
  );

  assert.deepEqual(inferPillarsFromTags('收官', ['官子']), ['endgame']);
});

test('puzzleMatchesCurriculumUnit respects explicit curriculumUnitIds and falls back cleanly for legacy puzzles', () => {
  // Explicit unit IDs take priority
  assert.equal(
    puzzleMatchesCurriculumUnit(
      {
        levels: ['8k-4k'],
        stage: '中盘',
        topic: ['手筋'],
        curriculumUnitIds: ['advanced-middle'],
      },
      'advanced-middle'
    ),
    true
  );
  assert.equal(
    puzzleMatchesCurriculumUnit(
      {
        levels: ['8k-4k'],
        stage: '中盘',
        topic: ['手筋'],
        curriculumUnitIds: ['advanced-middle'],
      },
      'intermediate-middle'
    ),
    false
  );

  // Legacy puzzle without curriculumUnitIds falls back to level + inferred pillar
  assert.equal(
    puzzleMatchesCurriculumUnit(
      {
        levels: ['15k-9k'],
        stage: '中盘',
        topic: ['对杀'],
      },
      'elementary-semeai'
    ),
    true
  );
});
