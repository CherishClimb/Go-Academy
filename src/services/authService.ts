import {
  createUserWithEmailAndPassword,
  getRedirectResult,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signInWithPopup,
  signInWithRedirect,
  signOut,
  updateProfile,
  type User,
} from 'firebase/auth';
import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { auth, db, googleProvider } from '../config/firebase';
import { SCALE_CONFIG } from '../config/scaleConfig';
import { clearOriginalGameCache } from './originalGameService';
import type { AccountStatus, UserProfile, UserRole } from '../types/models';

function requireFirebase() {
  if (!auth || !db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return { auth, db };
}

export const CURRENT_PRIVACY_VERSION = '2026-12-29';

export async function ensureUserProfile(
  user: User,
  overrides: {
    displayName: string;
    realName: string;
    privacyAccepted: boolean;
  }
): Promise<void> {
  const { db } = requireFirebase();
  const ref = doc(db, 'users', user.uid);
  const snap = await getDoc(ref);
  if (snap.exists()) return;

  const cleanUsername = overrides.displayName.trim();
  const cleanRealName = overrides.realName.trim();
  if (cleanUsername.length < 2 || cleanUsername.includes('@')) {
    throw new Error('Username must be at least 2 characters and cannot contain "@".');
  }
  if (cleanRealName.length < 2) {
    throw new Error('Real name is required (visible only to teachers).');
  }
  if (!overrides.privacyAccepted) {
    throw new Error('Privacy consent is required to register.');
  }

  // Official Go rank always starts at 30k and is managed strictly by teachers/admins (Decision #2 & Codex M5)
  const payload: Record<string, unknown> = {
    schemaVersion: SCALE_CONFIG.SCHEMA_VERSION,
    email: user.email ?? '',
    displayName: cleanUsername,
    realName: cleanRealName,
    role: 'student' satisfies UserRole,
    status: 'pending' satisfies AccountStatus,
    rank: '30k',
    privacyAcceptedAt: serverTimestamp(),
    privacyVersion: CURRENT_PRIVACY_VERSION,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };

  await setDoc(ref, payload);
}

export async function registerWithEmail(params: {
  email: string;
  password: string;
  displayName: string;
  realName: string;
  privacyAccepted: boolean;
}): Promise<User> {
  const { auth } = requireFirebase();
  const cleanUsername = params.displayName.trim();
  const cleanRealName = params.realName.trim();
  if (cleanUsername.length < 2 || cleanUsername.includes('@')) {
    throw new Error('Username must be at least 2 characters and cannot contain "@".');
  }
  if (cleanRealName.length < 2) {
    throw new Error('Real name is required (visible only to teachers).');
  }
  if (!params.privacyAccepted) {
    throw new Error('Privacy consent is required to register.');
  }

  const cred = await createUserWithEmailAndPassword(
    auth,
    params.email.trim(),
    params.password
  );

  if (cleanUsername) {
    await updateProfile(cred.user, { displayName: cleanUsername });
  }

  await ensureUserProfile(cred.user, {
    displayName: cleanUsername,
    realName: cleanRealName,
    privacyAccepted: params.privacyAccepted,
  });

  return cred.user;
}

export async function signInWithEmail(
  email: string,
  password: string
): Promise<User> {
  const { auth } = requireFirebase();
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  // Do not auto-create incomplete profiles on sign-in; AcademyPage guides new/incomplete accounts through consent onboarding.
  return cred.user;
}

export async function sendPasswordReset(email: string): Promise<void> {
  const { auth } = requireFirebase();
  const cleanEmail = email.trim();
  if (!cleanEmail) {
    throw new Error('Please enter your email address first.');
  }
  await sendPasswordResetEmail(auth, cleanEmail);
}

export async function signInWithGoogle(): Promise<User | null> {
  const { auth } = requireFirebase();
  try {
    const cred = await signInWithPopup(auth, googleProvider);
    // Do NOT auto-create a profile here: brand-new Google users must complete username + real name + DSGVO consent (Decision 1B).
    return cred.user;
  } catch (err: unknown) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    if (
      code === 'auth/popup-blocked' ||
      code === 'auth/operation-not-supported-in-this-environment'
    ) {
      await signInWithRedirect(auth, googleProvider);
      return null;
    }
    if (code === 'auth/operation-not-allowed') {
      throw new Error(
        'Google Sign-In is not enabled yet. In Firebase Console → Authentication → Sign-in method, enable Google.'
      );
    }
    if (code === 'auth/unauthorized-domain') {
      throw new Error(
        `Domain "${window.location.hostname}" is not authorized for Google Sign-In. Add it in Firebase Console → Authentication → Settings → Authorized domains.`
      );
    }
    throw err;
  }
}

export async function completeGoogleRedirectIfNeeded(): Promise<void> {
  if (!auth || !db) return;
  await getRedirectResult(auth);
}

export async function signOutUser(): Promise<void> {
  clearOriginalGameCache();
  try {
    sessionStorage.clear();
  } catch {
    // ignore storage errors
  }
  if (!auth) return;
  await signOut(auth);
}

/**
 * Self-profile update: only public username (`displayName`) is self-editable.
 * Official Go rank is strictly teacher/admin-managed (Decision #2 & firestore.rules).
 */
export async function updateOwnProfile(
  uid: string,
  updates: { displayName?: string }
): Promise<void> {
  const { db } = requireFirebase();
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (updates.displayName !== undefined) {
    const clean = updates.displayName.trim();
    if (clean.length < 2 || clean.includes('@')) {
      throw new Error('Username must be at least 2 characters and cannot contain "@".');
    }
    payload.displayName = clean;
  }
  await updateDoc(doc(db, 'users', uid), payload);
}

/**
 * Teachers and admins can approve/pause student accounts (pending <-> active).
 * Enforced in firestore.rules so teachers can only edit student accounts and never roles.
 */
export async function setStudentStatus(
  uid: string,
  status: AccountStatus
): Promise<void> {
  const { db } = requireFirebase();
  await updateDoc(doc(db, 'users', uid), {
    status,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Admin-only role promotion (student | teacher | admin).
 */
export async function setUserRole(uid: string, role: UserRole): Promise<void> {
  const { db } = requireFirebase();
  await updateDoc(doc(db, 'users', uid), {
    role,
    updatedAt: serverTimestamp(),
  });
}

/**
 * Admin-only profile update for any user (displayName, rank, role, status).
 */
export async function adminUpdateUser(
  uid: string,
  updates: {
    displayName?: string;
    rank?: string;
    role?: UserRole;
    status?: AccountStatus;
  }
): Promise<void> {
  const { db } = requireFirebase();
  const payload: Record<string, unknown> = {
    updatedAt: serverTimestamp(),
  };
  if (updates.displayName !== undefined) {
    payload.displayName = updates.displayName.trim();
  }
  if (updates.rank !== undefined) {
    payload.rank = updates.rank.trim();
  }
  if (updates.role !== undefined) {
    payload.role = updates.role;
  }
  if (updates.status !== undefined) {
    payload.status = updates.status;
  }
  await updateDoc(doc(db, 'users', uid), payload);
}

function mapUserDoc(uid: string, data: Record<string, unknown>): UserProfile {
  return {
    uid,
    email: typeof data.email === 'string' ? data.email : '',
    displayName: typeof data.displayName === 'string' ? data.displayName : 'Go Player',
    realName: typeof data.realName === 'string' ? data.realName : undefined,
    role:
      data.role === 'admin' || data.role === 'teacher' || data.role === 'student'
        ? data.role
        : 'student',
    status: data.status === 'active' ? 'active' : 'pending',
    rank: typeof data.rank === 'string' ? data.rank : '30k',
    privacyAcceptedAt:
      (data.privacyAcceptedAt as UserProfile['privacyAcceptedAt']) ?? null,
    privacyVersion:
      typeof data.privacyVersion === 'string' ? data.privacyVersion : undefined,
    createdAt: (data.createdAt as UserProfile['createdAt']) ?? null,
    updatedAt: (data.updatedAt as UserProfile['updatedAt']) ?? null,
  };
}

export function subscribeToPendingStudents(
  onData: (users: UserProfile[]) => void,
  onError: (err: Error) => void
): Unsubscribe {
  const { db } = requireFirebase();
  const q = query(
    collection(db, 'users'),
    where('role', '==', 'student'),
    where('status', '==', 'pending')
  );
  return onSnapshot(
    q,
    (snapshot) => {
      const list = snapshot.docs
        .map((d) => mapUserDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => (b.createdAt?.toMillis() ?? 0) - (a.createdAt?.toMillis() ?? 0));
      onData(list);
    },
    (error) => onError(error)
  );
}

export function subscribeToUsers(
  onData: (users: UserProfile[]) => void,
  onError: (err: Error) => void,
  roleFilter?: UserRole
): Unsubscribe {
  const { db } = requireFirebase();
  const baseCol = collection(db, 'users');
  const q = roleFilter ? query(baseCol, where('role', '==', roleFilter)) : baseCol;

  return onSnapshot(
    q,
    (snapshot) => {
      const list = snapshot.docs
        .map((d) => mapUserDoc(d.id, d.data() as Record<string, unknown>))
        .sort((a, b) => {
          const aMs = a.createdAt?.toMillis() ?? 0;
          const bMs = b.createdAt?.toMillis() ?? 0;
          return bMs - aMs;
        });
      onData(list);
    },
    (error) => onError(error)
  );
}

/**
 * Scale-safe one-shot fetch for a specific class roster (`studentIds`) via chunked `documentId() in [...]`.
 * Avoids subscribing to all 200-500 academy students whenever a teacher opens one class!
 */
export async function fetchUsersByIds(
  uids: readonly string[]
): Promise<UserProfile[]> {
  const unique = Array.from(new Set(uids.filter((id) => id.trim().length > 0)));
  if (unique.length === 0) return [];
  const { db } = requireFirebase();
  const results: UserProfile[] = [];
  const chunkSize = SCALE_CONFIG.FIRESTORE_IN_CHUNK_SIZE;
  for (let i = 0; i < unique.length; i += chunkSize) {
    const chunk = unique.slice(i, i + chunkSize);
    const snap = await getDocs(
      query(collection(db, 'users'), where(documentId(), 'in', chunk))
    );
    for (const d of snap.docs) {
      results.push(mapUserDoc(d.id, d.data() as Record<string, unknown>));
    }
  }
  return results;
}

/**
 * One-shot fetch of active students used lazily when a teacher opens Roster & Settings to enroll a student.
 */
export async function fetchActiveStudents(): Promise<UserProfile[]> {
  const { db } = requireFirebase();
  const snap = await getDocs(
    query(
      collection(db, 'users'),
      where('role', '==', 'student'),
      where('status', '==', 'active')
    )
  );
  return snap.docs
    .map((d) => mapUserDoc(d.id, d.data() as Record<string, unknown>))
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}
