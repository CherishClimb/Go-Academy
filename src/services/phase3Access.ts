import { doc, type Transaction } from 'firebase/firestore';
import { auth, db } from '../config/firebase';
import type { ClassDoc, UserProfile } from '../types/models';

export function requireDb() {
  if (!db) throw new Error('Firebase is not configured.');
  return db;
}

export function requireActor(actorUid = auth?.currentUser?.uid): string {
  if (!actorUid || auth?.currentUser?.uid !== actorUid) throw new Error('Authenticated actor UID required.');
  return actorUid;
}

/** Reads only the actor profile and the parent class; no student directory reads. */
export async function classAccess(transaction: Transaction, classId: string, actorUid: string) {
  requireActor(actorUid);
  const firestore = requireDb();
  const [profileSnap, classSnap] = await Promise.all([
    transaction.get(doc(firestore, 'users', actorUid)),
    transaction.get(doc(firestore, 'classes', classId)),
  ]);
  if (!profileSnap.exists() || !classSnap.exists()) throw new Error('Profile or class does not exist.');
  const profile = profileSnap.data() as UserProfile;
  const classroom = classSnap.data() as ClassDoc;
  if (profile.status !== 'active') throw new Error('Active account required.');
  const teacher = profile.role === 'admin'
    || (profile.role === 'teacher' && classroom.teacherId === actorUid);
  const student = profile.role === 'student' && classroom.studentIds.includes(actorUid);
  if (!teacher && !student) throw new Error('Class access denied.');
  return { teacher, student, classroom };
}

export function checkVersion(actual: number, expected: number): void {
  if (!Number.isSafeInteger(expected) || actual !== expected) {
    throw new Error(`Version conflict: expected ${expected}, found ${actual}. Reload and retry.`);
  }
}

/** Leave headroom below Firestore's 1 MiB document limit. */
export function checkPayloadSize(value: unknown): void {
  if (new TextEncoder().encode(JSON.stringify(value)).length > 750_000) {
    throw new Error('Document exceeds the 750000 byte application limit; export and reset/archive it.');
  }
}
