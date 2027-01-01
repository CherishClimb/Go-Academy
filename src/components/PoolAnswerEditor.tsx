import { useState } from 'react';
import { AuthorGoBoard, type BoardBranchMarker } from './AuthorGoBoard';
import { VariationTreeGraph } from './VariationTreeGraph';
import { useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import type { GameMove } from '../lib/goEngine';
import { positionKey } from '../lib/poolPayload';
import { hasRightAnswer, mergeVariation, setBranchOutcome } from '../lib/solvedTree';
import {
  buildUnifiedMoveTree,
  deleteVariationBranch,
  findPathForSequence,
  flattenVariationBranches,
  moveToGtp,
  resolveTreePath,
} from '../lib/variationTree';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type { VariationMoveNode, VariationOutcome } from '../types/puzzle';

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

/**
 * 'conflict': somebody else changed the answers since they were loaded. 'replaced': the ID now
 * belongs to another position. Nothing was saved in either case.
 */
export type AnswerSaveResult = 'saved' | 'failed' | 'conflict' | 'replaced';

interface PoolAnswerEditorProps {
  puzzle: AuthorDraftPuzzle & { otherMoves?: VariationMoveNode[] };
  /** Without it the tree can only be browsed. */
  onSave?: (roots: VariationMoveNode[]) => Promise<AnswerSaveResult>;
  /** Loads the stored version into `puzzle`. Resolves to null when that failed. */
  onReload?: () => Promise<AuthorDraftPuzzle | null>;
  saving: boolean;
  /** Told whether moves were played that are not saved yet. */
  onUnsavedChange: (unsaved: boolean) => void;
  children?: React.ReactNode;
}

/** Board and variation tree of one pool puzzle. Needs a `key` made of its ID and its position. */
export function PoolAnswerEditor({
  puzzle,
  onSave,
  onReload,
  saving,
  onUnsavedChange,
  children,
}: PoolAnswerEditorProps) {
  const { locale } = useI18n();
  const say = (zh: string, en: string, de: string) =>
    locale === 'zh' ? zh : locale === 'de' ? de : en;

  const [path, setPath] = useState<number[]>([]);
  /** Moves played beyond the selected node; not part of the tree yet. */
  const [played, setPlayedState] = useState<GameMove[]>([]);
  const [undoRoots, setUndoRoots] = useState<VariationMoveNode[] | null>(null);
  const [problem, setProblem] = useState<Exclude<AnswerSaveResult, 'saved'> | null>(null);
  /** Shows the second tree of a puzzle that holds two different ones. */
  const [showOther, setShowOther] = useState(false);

  function setPlayed(next: GameMove[]) {
    setPlayedState(next);
    onUnsavedChange(next.length > 0);
  }
  function goTo(next: number[]) {
    if (saving) return;
    if (
      played.length > 0 &&
      !window.confirm(
        say(
          `刚才摆的 ${played.length} 手还没保存，要放弃吗？`,
          `The ${played.length} move(s) you just played are not saved. Discard them?`,
          `Die ${played.length} gerade gespielten Züge sind nicht gespeichert. Verwerfen?`
        )
      )
    ) {
      return;
    }
    setPlayed([]);
    setPath(next);
  }

  const otherTree = puzzle.otherMoves ?? [];
  const tree = showOther && otherTree.length > 0 ? otherTree : buildUnifiedMoveTree(puzzle);
  const selected = resolveTreePath(tree, path);
  const line = [...selected.moves, ...played];
  const board = replayVariationToStep(
    puzzle.boardSize,
    puzzle.stones,
    puzzle.toPlay,
    line,
    line.length
  );
  const lineText = line.map((m) => moveToGtp(m, puzzle.boardSize)).join(' → ');
  const branches = played.length === 0 ? selected.children : [];
  const markers: BoardBranchMarker[] = branches.flatMap((c, idx) =>
    c.pass || c.x === undefined || c.y === undefined
      ? []
      : [{ x: c.x, y: c.y, label: LETTERS[idx] ?? String(idx + 1), outcome: c.outcome }]
  );

  function stepBack() {
    if (saving) return;
    if (played.length > 0) setPlayed(played.slice(0, -1));
    else setPath(path.slice(0, -1));
  }

  function handlePoint(x: number, y: number, button: 'left' | 'right') {
    if (saving) return;
    if (button === 'right') {
      stepBack();
      return;
    }
    const known = branches.findIndex((c) => !c.pass && c.x === x && c.y === y);
    if (known >= 0) {
      setPath([...path, known]);
      return;
    }
    if (!onSave || board.stones.some((s) => s.x === x && s.y === y)) return;
    const next: GameMove[] = [...line, { type: 'play', x, y, color: board.toPlay }];
    const legal =
      replayVariationToStep(puzzle.boardSize, puzzle.stones, puzzle.toPlay, next, next.length)
        .error === null;
    if (legal) setPlayed(next.slice(selected.moves.length));
  }

  /** Saves the new tree, then selects `nextLine` in it. */
  async function save(roots: VariationMoveNode[], nextLine: readonly GameMove[], undoing = false) {
    if (!onSave || saving) return;
    if (
      !hasRightAnswer(roots) &&
      hasRightAnswer(tree) &&
      !window.confirm(
        say(
          '这样改之后，这道题就没有正解了，学生怎么下都不会对。仍然保存吗？',
          'After this change the puzzle has no correct answer, so students cannot solve it. Save anyway?',
          'Danach hat die Aufgabe keine richtige Lösung mehr und ist nicht lösbar. Trotzdem speichern?'
        )
      )
    ) {
      return;
    }
    setProblem(null);
    const result = await onSave(roots);
    if (result !== 'saved') {
      setProblem(result);
      return;
    }
    setShowOther(false);
    setUndoRoots(undoing ? null : tree);
    setPlayed([]);
    setPath((nextLine.length > 0 && findPathForSequence(roots, nextLine)) || []);
  }

  /** Continues on the newest stored version. Moves just played stay on the board to be saved again. */
  async function reload() {
    const newest = onReload && !saving ? await onReload() : null;
    // Another position: this editor is replaced, and moves played on the old one mean nothing.
    if (!newest || positionKey(newest) !== positionKey(puzzle)) return;
    setProblem(null);
    setShowOther(false);
    // The last change was made to a version that no longer exists.
    setUndoRoots(null);
    if (played.length > 0) {
      setPlayed(line);
      setPath([]);
    } else {
      setPath(findPathForSequence(buildUnifiedMoveTree(newest), line) ?? []);
    }
  }

  function handleDelete() {
    const roots = deleteVariationBranch(tree, path);
    const count = (t: readonly VariationMoveNode[]) =>
      flattenVariationBranches(t, puzzle.boardSize).length;
    const removed = Math.max(1, count(tree) - count(roots));
    const ok = window.confirm(
      say(
        `删除「${lineText}」这一支（共 ${removed} 条变化）吗？`,
        `Delete the branch ${lineText} (${removed} variation(s))?`,
        `Zweig ${lineText} löschen (${removed} Variante(n))?`
      )
    );
    if (ok) void save(roots, []);
  }

  const mark = (outcome: VariationOutcome) => void save(setBranchOutcome(tree, path, outcome), line);
  const store = (outcome: VariationOutcome) => void save(mergeVariation(tree, line, outcome), line);
  const outcome = selected.node?.outcome ?? 'unknown';
  const rightLabel = say('✓ 正解', '✓ Correct', '✓ Richtig');
  const wrongLabel = say('✕ 错解', '✕ Wrong', '✕ Falsch');
  const navBtn =
    'cursor-pointer rounded border border-stone-300 px-2.5 py-0.5 font-mono font-bold hover:bg-stone-100 disabled:opacity-40';
  const greenBtn =
    'cursor-pointer rounded-lg bg-emerald-600 px-2.5 py-1 font-bold text-white hover:bg-emerald-700 disabled:opacity-50';
  const redBtn =
    'cursor-pointer rounded-lg bg-rose-600 px-2.5 py-1 font-bold text-white hover:bg-rose-700 disabled:opacity-50';
  const plainBtn =
    'cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1 font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-50';

  return (
    <div className="grid gap-4 md:grid-cols-[minmax(280px,440px)_minmax(0,1fr)] md:items-start">
      <div className="md:sticky md:top-3 md:self-start">
        <div className="mx-auto w-full max-w-[min(440px,calc(100vh-160px))]">
          <AuthorGoBoard
            boardSize={puzzle.boardSize}
            stones={board.stones}
            lastMove={board.lastMove}
            branchMarkers={markers}
            cropBounds={null}
            interactive
            activeTool="play"
            playColor={board.toPlay}
            onPointAction={handlePoint}
          />
        </div>
        <div className="mt-2 flex items-center justify-between gap-2 text-xs">
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={line.length === 0 || saving}
              onClick={() => goTo([])}
              className={navBtn}
            >
              |&lt;
            </button>
            <button
              type="button"
              disabled={line.length === 0 || saving}
              onClick={stepBack}
              className={navBtn}
            >
              &lt;
            </button>
            <button
              type="button"
              disabled={branches.length === 0 || saving}
              onClick={() => goTo([...path, 0])}
              className={navBtn}
            >
              &gt;
            </button>
          </div>
          <span className="font-mono text-stone-600">#{line.length}</span>
        </div>
      </div>

      <div className="min-w-0 space-y-3 md:max-h-[calc(100vh-10rem)] md:overflow-y-auto md:pr-1">
        <VariationTreeGraph
          roots={tree}
          boardSize={puzzle.boardSize}
          activePath={path}
          onSelectPath={goTo}
          compact
        />

        {onSave && (
          <div
            className={`space-y-2 rounded-xl border p-3 text-xs ${
              played.length > 0 ? 'border-amber-300 bg-amber-50' : 'border-stone-200 bg-stone-50/70'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <h4 className="font-bold text-stone-900">
                {say('修改答案', 'Edit answers', 'Lösungen bearbeiten')}
              </h4>
              {undoRoots && played.length === 0 && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void save(undoRoots, [], true)}
                  className={plainBtn}
                >
                  {say('撤销上一次修改', 'Undo last change', 'Letzte Änderung rückgängig')}
                </button>
              )}
            </div>
            {otherTree.length > 0 && (
              <div className="space-y-1.5 rounded-lg border border-red-300 bg-red-50 p-2">
                <p className="font-semibold text-red-700">
                  {say(
                    `⚠️ 题库里这道题存有两份不同的变化图（旧版本遗留），无法自动判断哪份是最新的。现在显示第 ${showOther ? 2 : 1} 份。`,
                    `⚠️ This puzzle holds two different variation trees from an older version, and it is unclear which one is current. You are looking at no. ${showOther ? 2 : 1}.`,
                    `⚠️ Zu dieser Aufgabe sind aus einer älteren Version zwei verschiedene Variantenbäume gespeichert; welcher aktuell ist, lässt sich nicht erkennen. Angezeigt wird Nr. ${showOther ? 2 : 1}.`
                  )}
                </p>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    disabled={saving || played.length > 0}
                    onClick={() => {
                      setPath([]);
                      setShowOther(!showOther);
                    }}
                    className={plainBtn}
                  >
                    {say('看另一份', 'Show the other one', 'Den anderen anzeigen')}
                  </button>
                  <button
                    type="button"
                    disabled={saving || played.length > 0}
                    onClick={() => void save(tree, line)}
                    className={greenBtn}
                  >
                    {say('保留这一份', 'Keep this one', 'Diesen behalten')}
                  </button>
                </div>
              </div>
            )}
            {!hasRightAnswer(tree) && (
              <p className="font-semibold text-red-700">
                {say(
                  '⚠️ 这道题还没有正解。',
                  '⚠️ This puzzle has no correct answer yet.',
                  '⚠️ Diese Aufgabe hat noch keine richtige Lösung.'
                )}
              </p>
            )}
            {line.length === 0 ? (
              <p className="text-stone-600">
                {say(
                  '点选一个分支可改对错或删除；直接在棋盘上落子可录入新变化。',
                  'Select a branch to change or delete it, or play on the board to add a new line.',
                  'Zweig auswählen, um ihn zu ändern oder zu löschen, oder auf dem Brett eine neue Variante spielen.'
                )}
              </p>
            ) : (
              <>
                <p className="break-words font-mono text-stone-800">{lineText}</p>
                <div className="flex flex-wrap items-center gap-1.5">
                  {played.length > 0 ? (
                    <>
                      <button type="button" disabled={saving} onClick={() => store('right')} className={greenBtn}>
                        {say('存为', 'Save as', 'Speichern:')} {rightLabel}
                      </button>
                      <button type="button" disabled={saving} onClick={() => store('wrong')} className={redBtn}>
                        {say('存为', 'Save as', 'Speichern:')} {wrongLabel}
                      </button>
                      <button type="button" disabled={saving} onClick={() => setPlayed([])} className={plainBtn}>
                        {say('放弃', 'Discard', 'Verwerfen')}
                      </button>
                    </>
                  ) : (
                    <>
                      {outcome !== 'right' && (
                        <button type="button" disabled={saving} onClick={() => mark('right')} className={greenBtn}>
                          {say('改为', 'Mark', 'Markieren:')} {rightLabel}
                        </button>
                      )}
                      {outcome !== 'wrong' && (
                        <button type="button" disabled={saving} onClick={() => mark('wrong')} className={redBtn}>
                          {say('改为', 'Mark', 'Markieren:')} {wrongLabel}
                        </button>
                      )}
                      <button type="button" disabled={saving} onClick={handleDelete} className={plainBtn}>
                        🗑️ {say('删除这一支', 'Delete branch', 'Zweig löschen')}
                      </button>
                    </>
                  )}
                </div>
              </>
            )}
            {saving && <p className="text-stone-500">{say('保存中…', 'Saving…', 'Wird gespeichert…')}</p>}
            {(problem === 'conflict' || problem === 'replaced') && !saving && (
              <div className="space-y-1.5">
                <p className="font-semibold text-red-700">
                  {problem === 'replaced' ? say(
                    '没有保存：这个编号现在是另一道题（棋形不同），刚才的修改不再适用。请载入最新版本。',
                    'Not saved: this ID now belongs to a different position, so your change no longer applies. Please load the newest version.',
                    'Nicht gespeichert: Diese ID gehört jetzt zu einer anderen Stellung, die Änderung passt nicht mehr. Bitte die neueste Version laden.'
                  ) : say(
                    '没有保存：打开之后，这道题的答案被别人改过。载入最新版本后可以继续；刚才摆的棋会保留在棋盘上。',
                    'Not saved: somebody else changed the answers after you opened this puzzle. Load the newest version to go on; the moves you just played stay on the board.',
                    'Nicht gespeichert: Die Lösungen wurden inzwischen von jemand anderem geändert. Nach dem Laden der neuesten Version geht es weiter; gerade gespielte Züge bleiben auf dem Brett.'
                  )}
                </p>
                {onReload && (
                  <button type="button" onClick={() => void reload()} className={plainBtn}>
                    {say('载入最新版本', 'Load newest version', 'Neueste Version laden')}
                  </button>
                )}
              </div>
            )}
            {problem === 'failed' && !saving && (
              <p className="font-semibold text-red-700">
                {say(
                  '没有保存成功，题库里的答案没有变。请重试。',
                  'Not saved; the stored answers are unchanged. Please try again.',
                  'Nicht gespeichert; die Lösungen sind unverändert. Bitte erneut versuchen.'
                )}
              </p>
            )}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}
