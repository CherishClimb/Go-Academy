/**
 * REST helpers for seeding & asserting against local Firebase Auth + Firestore Emulators
 * (uses admin `Authorization: Bearer owner` ONLY for test fixture setup/teardown, and
 * user-scoped ID tokens for Firestore security rule isolation checks).
 */

export const PROJECT_ID = process.env.VITE_FIREBASE_PROJECT_ID || 'demo-fwga';
export const AUTH_EMU =
  process.env.VITE_FIREBASE_AUTH_EMULATOR_URL || 'http://127.0.0.1:9099';
export const FS_EMU = `http://${process.env.VITE_FIREBASE_FIRESTORE_EMULATOR_HOST || '127.0.0.1'}:${process.env.VITE_FIREBASE_FIRESTORE_EMULATOR_PORT || '8080'}`;

const FS_DOC_BASE = `${FS_EMU}/v1/projects/${PROJECT_ID}/databases/(default)/documents`;

export interface TestUserSpec {
  email: string;
  password: string;
  displayName: string;
  realName: string;
  role: 'teacher' | 'student' | 'admin';
  rank: string;
}

export async function clearEmulators(): Promise<void> {
  await Promise.all([
    fetch(`${AUTH_EMU}/emulator/v1/projects/${PROJECT_ID}/accounts`, {
      method: 'DELETE',
    }),
    fetch(
      `${FS_EMU}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
      { method: 'DELETE' }
    ),
  ]);
}

function toFsValue(v: unknown): Record<string, unknown> {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (typeof v === 'string') return { stringValue: v };
  if (v instanceof Date) return { timestampValue: v.toISOString() };
  if (Array.isArray(v)) {
    return { arrayValue: { values: v.map(toFsValue) } };
  }
  if (typeof v === 'object') {
    const fields: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (val !== undefined) fields[k] = toFsValue(val);
    }
    return { mapValue: { fields } };
  }
  return { stringValue: String(v) };
}

export async function setFsDoc(
  path: string,
  data: Record<string, unknown>
): Promise<void> {
  const fields: Record<string, unknown> = {};
  for (const [k, val] of Object.entries(data)) {
    if (val !== undefined) fields[k] = toFsValue(val);
  }
  const res = await fetch(`${FS_DOC_BASE}/${path}`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: 'Bearer owner',
    },
    body: JSON.stringify({ fields }),
  });
  if (!res.ok) {
    throw new Error(`setFsDoc(${path}) failed: ${res.status} ${await res.text()}`);
  }
}

export async function deleteFsDoc(path: string): Promise<void> {
  const res = await fetch(`${FS_DOC_BASE}/${path}`, {
    method: 'DELETE',
    headers: { Authorization: 'Bearer owner' },
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`deleteFsDoc(${path}) failed: ${res.status} ${await res.text()}`);
  }
}

export async function listFsDocs(
  collectionPath: string
): Promise<Array<{ name: string; fields?: Record<string, unknown> }>> {
  const res = await fetch(`${FS_DOC_BASE}/${collectionPath}`, {
    headers: { Authorization: 'Bearer owner' },
  });
  if (!res.ok) {
    throw new Error(`listFsDocs(${collectionPath}) failed: ${res.status} ${await res.text()}`);
  }
  const json = (await res.json()) as {
    documents?: Array<{ name: string; fields?: Record<string, unknown> }>;
  };
  return json.documents ?? [];
}

export async function getFsDocAsUser(
  path: string,
  idToken: string
): Promise<Response> {
  return fetch(`${FS_DOC_BASE}/${path}`, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
}

export async function seedAuthUser(
  spec: TestUserSpec
): Promise<{ uid: string; idToken: string }> {
  const signUpRes = await fetch(
    `${AUTH_EMU}/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-fwga-api-key`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: spec.email,
        password: spec.password,
        returnSecureToken: true,
      }),
    }
  );
  if (!signUpRes.ok) {
    throw new Error(
      `seedAuthUser(${spec.email}) failed: ${signUpRes.status} ${await signUpRes.text()}`
    );
  }
  const authData = (await signUpRes.json()) as {
    localId: string;
    idToken: string;
  };
  const now = new Date();
  await setFsDoc(`users/${authData.localId}`, {
    schemaVersion: 1,
    email: spec.email,
    displayName: spec.displayName,
    realName: spec.realName,
    role: spec.role,
    status: 'active',
    rank: spec.rank,
    privacyVersion: '2026-04-dsgvo-v1',
    privacyAcceptedAt: now,
    createdAt: now,
    updatedAt: now,
  });
  return { uid: authData.localId, idToken: authData.idToken };
}
