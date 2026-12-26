import { doc, onSnapshot, runTransaction, serverTimestamp } from 'firebase/firestore';
import { createRoot, normalizeTree, type BoardSize, type GameTreeState } from '../lib/goEngine';
import { parseSgf } from '../lib/sgf';
import type { BoardControlMode, TeachingBoardDoc } from '../types/phase3';
import { checkPayloadSize, checkVersion, classAccess, requireActor, requireDb } from './phase3Access';

const boardRef = (classId: string) => doc(requireDb(), 'classes', classId, 'boards', 'live');

export function subscribeToTeachingBoard(
  classId: string, onData: (board: TeachingBoardDoc | null) => void, onError: (error: Error) => void,
) {
  return onSnapshot(boardRef(classId), snap => onData(snap.exists() ? snap.data() as TeachingBoardDoc : null), onError);
}

function treeFromBoard(board: TeachingBoardDoc): GameTreeState {
  if (Object.keys(board.studentNodes).some(id => Object.hasOwn(board.nodes, id))) {
    throw new Error('Student nodes cannot shadow teacher nodes.');
  }
  return normalizeTree({ boardSize: board.boardSize, handicap: 0, rootNodeId: board.rootNodeId,
    activeNodeId: board.activeNodeId, nodes: { ...board.nodes, ...board.studentNodes } });
}

function validateBoard(board: TeachingBoardDoc): void {
  if (!['teacher_only', 'selected_student', 'unlocked'].includes(board.controlMode)) {
    throw new Error('Invalid board control mode.');
  }
  if ((board.controlMode === 'selected_student') !== (typeof board.activeStudentUid === 'string'
    && board.activeStudentUid.length > 0)) throw new Error('Invalid selected student configuration.');
  if (board.controlMode !== 'selected_student' && board.activeStudentUid !== null) {
    throw new Error('Active student must be null outside selected_student mode.');
  }
  // Validate canonical history independently of the untrusted student overlay.
  normalizeTree({ boardSize: board.boardSize, handicap: 0, rootNodeId: board.rootNodeId,
    activeNodeId: board.rootNodeId, nodes: board.nodes });
  treeFromBoard(board);
  checkPayloadSize(board);
}

async function replaceBoard(classId: string, actorUid: string, tree: GameTreeState, sourceGameId: string | null) {
  requireActor(actorUid);
  const canonical = normalizeTree(tree);
  const ref = boardRef(classId);
  await runTransaction(requireDb(), async transaction => {
    const access = await classAccess(transaction, classId, actorUid);
    if (!access.teacher) throw new Error('Teacher or admin required.');
    const snapshot = await transaction.get(ref);
    if (sourceGameId) {
      const source = await transaction.get(doc(requireDb(), 'games', sourceGameId));
      if (!source.exists() || source.data().classId !== classId) throw new Error('Source game must belong to this class.');
    }
    const board: TeachingBoardDoc = {
      boardSize: canonical.boardSize, controlMode: 'teacher_only', activeStudentUid: null,
      rootNodeId: canonical.rootNodeId, nodes: canonical.nodes, studentNodes: {},
      activeNodeId: canonical.activeNodeId, sourceGameId,
      version: snapshot.exists() ? snapshot.data().version + 1 : 1, updatedBy: actorUid, updatedAt: null,
    };
    validateBoard(board);
    transaction.set(ref, { ...board, updatedAt: serverTimestamp() });
  });
}

export function initOrResetTeachingBoard(classId: string, actorUid: string, boardSize: BoardSize, handicap = 0) {
  return replaceBoard(classId, actorUid, createRoot(boardSize, handicap), null);
}

/** Mutators must be synchronous and side-effect free: Firestore may retry them. */
export async function updateTeacherBoard(
  classId: string, actorUid: string, expectedVersion: number,
  mutator: (board: TeachingBoardDoc) => TeachingBoardDoc,
) {
  requireActor(actorUid);
  const ref = boardRef(classId);
  await runTransaction(requireDb(), async transaction => {
    const access = await classAccess(transaction, classId, actorUid);
    if (!access.teacher) throw new Error('Teacher or admin required.');
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists()) throw new Error('Teaching board does not exist.');
    const current = snapshot.data() as TeachingBoardDoc;
    checkVersion(current.version, expectedVersion);
    const next = { ...mutator({ ...current, nodes: structuredClone(current.nodes),
      studentNodes: structuredClone(current.studentNodes) }),
      version: current.version + 1, updatedBy: actorUid, updatedAt: null };
    if (next.activeStudentUid && !access.classroom.studentIds.includes(next.activeStudentUid)) {
      throw new Error('Selected student must be enrolled in this class.');
    }
    validateBoard(next);
    transaction.set(ref, { ...next, updatedAt: serverTimestamp() });
  });
}

export async function setBoardControlMode(
  classId: string, actorUid: string, controlMode: BoardControlMode, activeStudentUid?: string | null,
) {
  if (!['teacher_only', 'selected_student', 'unlocked'].includes(controlMode)) throw new Error('Invalid control mode.');
  // This convenience operation reads its version within the same transaction.
  const ref = boardRef(classId);
  requireActor(actorUid);
  await runTransaction(requireDb(), async transaction => {
    const access = await classAccess(transaction, classId, actorUid);
    if (!access.teacher) throw new Error('Teacher or admin required.');
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists()) throw new Error('Teaching board does not exist.');
    const selected = controlMode === 'selected_student' && activeStudentUid ? activeStudentUid : null;
    if (selected && !access.classroom.studentIds.includes(selected)) throw new Error('Student is not enrolled.');
    transaction.update(ref, { controlMode: controlMode === 'selected_student' && !selected ? 'teacher_only' : controlMode,
      activeStudentUid: selected, version: snapshot.data().version + 1,
      updatedBy: actorUid, updatedAt: serverTimestamp() });
  });
}

export type StudentVariation = Pick<TeachingBoardDoc, 'studentNodes' | 'activeNodeId'>;
export async function updateStudentBoardVariation(
  classId: string, actorUid: string, expectedVersion: number,
  mutator: (overlay: StudentVariation) => StudentVariation,
) {
  const ref = boardRef(classId);
  requireActor(actorUid);
  await runTransaction(requireDb(), async transaction => {
    const access = await classAccess(transaction, classId, actorUid);
    const snapshot = await transaction.get(ref);
    if (!snapshot.exists()) throw new Error('Teaching board does not exist.');
    const board = snapshot.data() as TeachingBoardDoc;
    checkVersion(board.version, expectedVersion);
    if (!access.student || !(board.controlMode === 'unlocked'
      || (board.controlMode === 'selected_student' && board.activeStudentUid === actorUid))) {
      throw new Error('Student does not currently have board control.');
    }
    const result = mutator({ studentNodes: structuredClone(board.studentNodes), activeNodeId: board.activeNodeId });
    const patch = { studentNodes: result.studentNodes, activeNodeId: result.activeNodeId,
      version: board.version + 1, updatedBy: actorUid, updatedAt: serverTimestamp() };
    validateBoard({ ...board, studentNodes: result.studentNodes, activeNodeId: result.activeNodeId });
    transaction.update(ref, patch);
  });
}

export function promoteStudentVariations(classId: string, actorUid: string, expectedVersion: number) {
  return updateTeacherBoard(classId, actorUid, expectedVersion, board => ({ ...board,
    nodes: treeFromBoard(board).nodes, studentNodes: {} }));
}

export function clearStudentVariations(classId: string, actorUid: string, expectedVersion: number) {
  return updateTeacherBoard(classId, actorUid, expectedVersion, board => ({ ...board, studentNodes: {},
    activeNodeId: Object.hasOwn(board.nodes, board.activeNodeId) ? board.activeNodeId : board.rootNodeId }));
}

export function loadSgfToTeachingBoard(classId: string, actorUid: string, sgf: string, sourceGameId?: string) {
  return replaceBoard(classId, actorUid, parseSgf(sgf).tree, sourceGameId ?? null);
}
