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
  getDoc,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  type Unsubscribe,
} from 'firebase/firestore';
import { auth, db, googleProvider } from '../config/firebase';
import type { AccountStatus, UserProfile, UserRole } from '../types/models';

function requireFirebase() {
  if (!auth || !db) {
    throw new Error(
      'Firebase is not configured. Copy .env.example to .env.local and add your Firebase keys.'
    );
  }
  return { auth, db };
}

export async function ensureUserProfile(
  user: User,
  overrides?: { displayName?: string; rank?: string }
): Promise<void> {
  const { db } = requireFirebase();
  const ref = doc(db, 'users', user.uid);
  const snap = await getDoc(ref);
  if (snap.exists()) return;

  const fallbackName =
    overrides?.displayName?.trim() ||
    user.displayName?.trim() ||
    user.email?.split('@')[0] ||
    'Go Student';

  await setDoc(ref, {
    email: user.email ?? '',
    displayName: fallbackName,
    role: 'student' satisfies UserRole,
    status: 'pending' satisfies AccountStatus,
    rank: overrides?.rank?.trim() || '30k',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
}

export async function registerWithEmail(params: {
  email: string;
  password: string;
  displayName: string;
  rank?: string;
}): Promise<User> {
  const { auth } = requireFirebase();
  const cred = await createUserWithEmailAndPassword(
    auth,
    params.email.trim(),
    params.password
  );

  const cleanName = params.displayName.trim();
  if (cleanName) {
    await updateProfile(cred.user, { displayName: cleanName });
  }

  await ensureUserProfile(cred.user, {
    displayName: cleanName,
    rank: params.rank,
  });

  return cred.user;
}

export async function signInWithEmail(
  email: string,
  password: string
): Promise<User> {
  const { auth } = requireFirebase();
  const cred = await signInWithEmailAndPassword(auth, email.trim(), password);
  await ensureUserProfile(cred.user);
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
    await ensureUserProfile(cred.user);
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
  const cred = await getRedirectResult(auth);
  if (cred?.user) {
    await ensureUserProfile(cred.user);
  }
}

export async function signOutUser(): Promise<void> {
  if (!auth) return;
  await signOut(auth);
}

export async function updateOwnProfile(
  uid: string,
  updates: { displayName?: string; rank?: string }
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
    displayName: typeof data.displayName === 'string' ? data.displayName : 'Go Student',
    role:
      data.role === 'admin' || data.role === 'teacher' || data.role === 'student'
        ? data.role
        : 'student',
    status: data.status === 'active' ? 'active' : 'pending',
    rank: typeof data.rank === 'string' ? data.rank : '30k',
    createdAt: (data.createdAt as UserProfile['createdAt']) ?? null,
    updatedAt: (data.updatedAt as UserProfile['updatedAt']) ?? null,
  };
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
