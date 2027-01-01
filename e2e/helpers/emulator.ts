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
  const res = await fetch(`${FS_DOC_BASE}/${collectionPath}?pageSize=300`, {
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

function fromFsValue(v: Record<string, any>): unknown {
  if ('integerValue' in v) return Number(v.integerValue);
  if ('timestampValue' in v) return new Date(v.timestampValue as string);
  if ('arrayValue' in v) return (v.arrayValue.values ?? []).map(fromFsValue);
  if ('mapValue' in v) return fromFsFields(v.mapValue.fields ?? {});
  return Object.values(v)[0];
}

function fromFsFields(fields: Record<string, any>): Record<string, any> {
  return Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fromFsValue(v)]));
}

/** One document as plain values. Throws when it does not exist. */
export async function getFsDoc(path: string): Promise<Record<string, any>> {
  const res = await fetch(`${FS_DOC_BASE}/${path}`, {
    headers: { Authorization: 'Bearer owner' },
  });
  if (!res.ok) throw new Error(`getFsDoc(${path}) failed: ${res.status} ${await res.text()}`);
  return fromFsFields(((await res.json()) as { fields?: Record<string, any> }).fields ?? {});
}

/**
 * Writes some fields of a document as a signed-in user, so the security rules decide. The named
 * time fields get the time of the request, like `serverTimestamp()`. Returns null or the refusal.
 */
export async function updateFsDocAsUser(
  path: string,
  idToken: string,
  patch: Record<string, unknown>,
  timeFields: readonly string[] = ['updatedAt']
): Promise<string | null> {
  const fields = Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, toFsValue(v)]));
  const res = await fetch(`${FS_DOC_BASE}:commit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${idToken}` },
    body: JSON.stringify({
      writes: [{
        update: { name: `projects/${PROJECT_ID}/databases/(default)/documents/${path}`, fields },
        updateMask: { fieldPaths: Object.keys(fields) },
        updateTransforms: timeFields.map((fieldPath) => ({ fieldPath, setToServerValue: 'REQUEST_TIME' })),
      }],
    }),
  });
  if (res.ok) return null;
  const message = await res.text();
  if (res.status !== 403) throw new Error(`update of ${path}: ${res.status} ${message}`);
  return message;
}

/** Replaces the security rules of the emulator, until it starts again or its rules file changes. */
export async function setRules(content: string): Promise<void> {
  const res = await fetch(`${FS_EMU}/emulator/v1/projects/${PROJECT_ID}:securityRules`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer owner' },
    body: JSON.stringify({ rules: { files: [{ name: 'firestore.rules', content }] } }),
  });
  if (!res.ok) throw new Error(`setRules failed: ${res.status} ${await res.text()}`);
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
