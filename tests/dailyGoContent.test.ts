import test from 'node:test';
import assert from 'node:assert/strict';
import { DAILY_GO_STORIES, DAILY_GO_TERMS } from '../src/data/dailyGoContent.ts';
import {
  generateCaptureRound,
  generateLibertyRound,
  getGroupAndLiberties,
  hasZeroLibertyGroup,
} from '../src/lib/miniGoLogic.ts';
import { applyMove, type BoardPosition, type StoneColor } from '../src/lib/goEngine.ts';

function toBoard(size: number, stones: readonly { x: number; y: number; color: StoneColor }[]) {
  const board: (StoneColor | null)[][] = Array.from({ length: size }, () =>
    Array<StoneColor | null>(size).fill(null)
  );
  for (const s of stones) {
    assert.ok(s.x >= 0 && s.x < size && s.y >= 0 && s.y < size, `Out of bounds (${s.x},${s.y})`);
    assert.equal(board[s.y][s.x], null, `Duplicate stone at (${s.x},${s.y})`);
    board[s.y][s.x] = s.color;
  }
  return board;
}

test('every Daily Go Term diagram is a 100% legal Go position with no zero-liberty groups', () => {
  assert.ok(DAILY_GO_TERMS.length >= 8);
  for (const term of DAILY_GO_TERMS) {
    const board = toBoard(term.boardSize, term.stones);
    assert.equal(
      hasZeroLibertyGroup(board),
      false,
      `Term "${term.id}" contains an illegal zero-liberty stone group!`
    );
  }
});

test('Atari, Two Eyes, and Ko term diagrams satisfy exact Go rules', () => {
  const atari = DAILY_GO_TERMS.find((t) => t.id === 'term-atari')!;
  const atariBoard = toBoard(atari.boardSize, atari.stones);
  assert.equal(getGroupAndLiberties(atariBoard, 3, 3).liberties.length, 1);

  const twoEyes = DAILY_GO_TERMS.find((t) => t.id === 'term-two-eyes')!;
  const eyeBoard = toBoard(twoEyes.boardSize, twoEyes.stones);
  assert.equal(eyeBoard[0][0], null);
  assert.equal(eyeBoard[0][2], null);
  // Both (0,0) and (2,0) are completely surrounded orthogonally by Black
  assert.equal(eyeBoard[0][1], 'B');
  assert.equal(eyeBoard[1][0], 'B');
  assert.equal(eyeBoard[1][2], 'B');
  assert.equal(eyeBoard[0][3], 'B');

  // Verify Ko diagram: White plays (3,3) capturing Black (4,3), then immediate Black (4,3) is illegal Ko!
  const ko = DAILY_GO_TERMS.find((t) => t.id === 'term-ko')!;
  const koBoard9: (StoneColor | null)[][] = Array.from({ length: 9 }, () =>
    Array<StoneColor | null>(9).fill(null)
  );
  for (const s of ko.stones) koBoard9[s.y][s.x] = s.color;
  const pos: BoardPosition = {
    boardSize: 9,
    board: koBoard9,
    toPlay: 'W',
    captures: { B: 0, W: 0 },
    previousBoardKey: null,
    consecutivePasses: 0,
    finished: false,
  };
  const afterWhiteCapture = applyMove(pos, { type: 'play', color: 'W', x: 3, y: 3 });
  assert.equal(afterWhiteCapture.captures.W, 1, 'White (3,3) must capture exactly 1 Black stone');
  assert.equal(afterWhiteCapture.board[3][4], null, 'Black (4,3) must be removed');
  assert.throws(
    () => applyMove(afterWhiteCapture, { type: 'play', color: 'B', x: 4, y: 3 }),
    /ko/i,
    'Immediate Black recapture at (4,3) must be rejected as Ko'
  );
});

test('MiniLibertyGame generates 100% legal Liberty and Capture rounds', () => {
  for (let i = 0; i < 40; i += 1) {
    const lib = generateLibertyRound(i % 2 === 0 ? 'easy' : 'normal');
    const b1 = toBoard(lib.boardSize, lib.stones);
    assert.equal(hasZeroLibertyGroup(b1), false);
    const actual = getGroupAndLiberties(b1, lib.targetPoint.x, lib.targetPoint.y).liberties.length;
    assert.equal(actual, lib.answer);
    assert.ok(lib.choices.includes(lib.answer));

    const cap = generateCaptureRound(i % 2 === 0 ? 'easy' : 'normal');
    const b2 = toBoard(cap.boardSize, cap.stones);
    assert.equal(hasZeroLibertyGroup(b2), false);
    const whiteStone = cap.stones.find((s) => s.color === 'W')!;
    const whiteLibs = getGroupAndLiberties(b2, whiteStone.x, whiteStone.y).liberties;
    assert.equal(whiteLibs.length, 1);
    assert.equal(whiteLibs[0].x, cap.capturePoint.x);
    assert.equal(whiteLibs[0].y, cap.capturePoint.y);
  }
});

test('Daily Go Stories list is populated in all 3 locales', () => {
  assert.ok(DAILY_GO_STORIES.length >= 6);
  for (const story of DAILY_GO_STORIES) {
    assert.ok(story.title.zh && story.title.en && story.title.de);
    assert.ok(story.body.zh && story.body.en && story.body.de);
  }
});
