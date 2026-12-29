import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { onAuthStateChanged, type User } from 'firebase/auth';
import { doc, onSnapshot } from 'firebase/firestore';
import { auth, db, isFirebaseConfigured } from '../config/firebase';
import { completeGoogleRedirectIfNeeded } from '../services/authService';
import { clearOriginalGameCache } from '../services/originalGameService';
import type { UserProfile } from '../types/models';

interface AuthContextValue {
  firebaseUser: User | null;
  profile: UserProfile | null;
  loading: boolean;
  error: string | null;
  isConfigured: boolean;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [loading, setLoading] = useState<boolean>(isFirebaseConfigured);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isFirebaseConfigured || !auth || !db) {
      setLoading(false);
      return;
    }

    let unsubscribeProfile: (() => void) | null = null;

    void completeGoogleRedirectIfNeeded().catch((err: unknown) => {
      const message =
        err instanceof Error ? err.message : 'Google sign-in redirect failed.';
      setError(message);
    });

    const unsubscribeAuth = onAuthStateChanged(auth, (user) => {
      if (unsubscribeProfile) {
        unsubscribeProfile();
        unsubscribeProfile = null;
      }

      clearOriginalGameCache();
      setFirebaseUser(user);
      setError(null);

      if (!user) {
        setProfile(null);
        setLoading(false);
        return;
      }

      setLoading(true);
      const userRef = doc(db!, 'users', user.uid);

      unsubscribeProfile = onSnapshot(
        userRef,
        (snap) => {
          if (!snap.exists()) {
            // Do NOT auto-create a bare profile here (avoids racing email registration and enforces Google consent onboarding — Codex M5 & Decision 1B).
            setProfile(null);
            setLoading(false);
            return;
          }

          const data = snap.data() as Record<string, unknown>;
          setProfile({
            uid: snap.id,
            email: typeof data.email === 'string' ? data.email : user.email ?? '',
            displayName:
              typeof data.displayName === 'string'
                ? data.displayName
                : user.displayName ?? 'Go Student',
            realName:
              typeof data.realName === 'string' ? data.realName : undefined,
            role:
              data.role === 'admin' ||
              data.role === 'teacher' ||
              data.role === 'student'
                ? data.role
                : 'student',
            status: data.status === 'active' ? 'active' : 'pending',
            rank: typeof data.rank === 'string' ? data.rank : '30k',
            privacyAcceptedAt:
              (data.privacyAcceptedAt as UserProfile['privacyAcceptedAt']) ?? null,
            privacyVersion:
              typeof data.privacyVersion === 'string'
                ? data.privacyVersion
                : undefined,
            createdAt: (data.createdAt as UserProfile['createdAt']) ?? null,
            updatedAt: (data.updatedAt as UserProfile['updatedAt']) ?? null,
          });
          setLoading(false);
        },
        (err) => {
          setError(err.message);
          setLoading(false);
        }
      );
    });

    return () => {
      unsubscribeAuth();
      if (unsubscribeProfile) unsubscribeProfile();
    };
  }, []);

  const value = useMemo<AuthContextValue>(
    () => ({
      firebaseUser,
      profile,
      loading,
      error,
      isConfigured: isFirebaseConfigured,
    }),
    [firebaseUser, profile, loading, error]
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error('useAuth must be used inside <AuthProvider>.');
  }
  return ctx;
}
