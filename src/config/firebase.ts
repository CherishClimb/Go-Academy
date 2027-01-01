import { initializeApp, type FirebaseApp } from 'firebase/app';
import {
  connectAuthEmulator,
  getAuth,
  GoogleAuthProvider,
  type Auth,
} from 'firebase/auth';
import {
  connectFirestoreEmulator,
  getFirestore,
  initializeFirestore,
  memoryLocalCache,
  type Firestore,
} from 'firebase/firestore';

const useEmulators =
  import.meta.env.VITE_USE_FIREBASE_EMULATOR?.trim() === 'true';

const firebaseConfig = {
  apiKey:
    import.meta.env.VITE_FIREBASE_API_KEY?.trim() ||
    (useEmulators ? 'demo-fwga-api-key' : ''),
  authDomain:
    import.meta.env.VITE_FIREBASE_AUTH_DOMAIN?.trim() ||
    (useEmulators ? 'demo-fwga.firebaseapp.com' : ''),
  projectId:
    import.meta.env.VITE_FIREBASE_PROJECT_ID?.trim() ||
    (useEmulators ? 'demo-fwga' : ''),
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET?.trim() ?? '',
  messagingSenderId:
    import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID?.trim() ?? '',
  appId:
    import.meta.env.VITE_FIREBASE_APP_ID?.trim() ||
    (useEmulators ? '1:000000000000:web:demo' : ''),
};

const REQUIRED_KEYS: Array<keyof typeof firebaseConfig> = [
  'apiKey',
  'authDomain',
  'projectId',
  'appId',
];

export const missingFirebaseKeys = REQUIRED_KEYS.filter(
  (key) => !firebaseConfig[key]
);

export const isFirebaseConfigured = missingFirebaseKeys.length === 0;

let app: FirebaseApp | null = null;
let auth: Auth | null = null;
let db: Firestore | null = null;

if (isFirebaseConfigured) {
  app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  try {
    // Memory-only cache keeps active sessions fast while ensuring zero sensitive child records
    // remain persisted on shared classroom browsers after sign-out or tab close (Codex P1-15).
    db = initializeFirestore(app, {
      experimentalAutoDetectLongPolling: true,
      localCache: memoryLocalCache(),
    });
  } catch {
    try {
      db = initializeFirestore(app, {
        experimentalAutoDetectLongPolling: true,
      });
    } catch {
      db = getFirestore(app);
    }
  }
  if (useEmulators) {
    const authHost =
      import.meta.env.VITE_FIREBASE_AUTH_EMULATOR_URL?.trim() ||
      'http://127.0.0.1:9099';
    const fsHost =
      import.meta.env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST?.trim() ||
      '127.0.0.1';
    const fsPort = Number(
      import.meta.env.VITE_FIREBASE_FIRESTORE_EMULATOR_PORT?.trim() || '8080'
    );
    connectAuthEmulator(auth, authHost, { disableWarnings: true });
    connectFirestoreEmulator(db, fsHost, fsPort);
  }
}

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export { app, auth, db };
