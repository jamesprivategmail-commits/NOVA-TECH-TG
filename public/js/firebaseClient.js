// firebaseClient.js - Modular Firebase Web SDK initializer with structured error handling
import { initializeApp, getApps, getApp } from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-app.js';
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  sendPasswordResetEmail,
  signOut
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-auth.js';
import {
  getFirestore,
  doc,
  getDocFromServer
} from 'https://www.gstatic.com/firebasejs/11.10.0/firebase-firestore.js';

export const OperationType = Object.freeze({
  CREATE: 'create',
  UPDATE: 'update',
  DELETE: 'delete',
  LIST: 'list',
  GET: 'get',
  WRITE: 'write'
});

let initPromise = null;
let firebaseState = {
  ready: false,
  app: null,
  db: null,
  auth: null,
  googleProvider: null,
  config: null
};

export function handleFirestoreError(error, operationType, path = null) {
  const user = firebaseState.auth?.currentUser || null;
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: user?.uid || null,
      email: user?.email || null,
      emailVerified: Boolean(user?.emailVerified),
      isAnonymous: Boolean(user?.isAnonymous),
      tenantId: user?.tenantId || null,
      providerInfo: Array.isArray(user?.providerData)
        ? user.providerData.map((provider) => ({
            providerId: provider.providerId || null,
            email: provider.email || null
          }))
        : []
    },
    operationType,
    path
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export function isQuotaError(error) {
  const msg = String(error?.message || error || '');
  return /quota exceeded|resource-exhausted/i.test(msg);
}

export async function testConnection() {
  if (typeof window === 'undefined' || !firebaseState.db) return false;
  try {
    await getDocFromServer(doc(firebaseState.db, 'test', 'connection'));
    return true;
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
    return false;
  }
}

export async function initFirebase() {
  if (firebaseState.ready) return firebaseState;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const res = await fetch('/api/firebase-config', { cache: 'no-store' });
    if (!res.ok) {
      throw new Error('Could not load Firebase configuration from server');
    }
    const cfg = await res.json();
    if (!cfg?.projectId || !cfg?.apiKey || !cfg?.firestoreDatabaseId) {
      throw new Error('Incomplete Firebase configuration');
    }

    const app = getApps().length ? getApp() : initializeApp(cfg);
    // CRITICAL: Explicitly pass firestoreDatabaseId (never rely on '(default)')
    const db = getFirestore(app, cfg.firestoreDatabaseId);
    const auth = getAuth(app);
    const googleProvider = new GoogleAuthProvider();
    googleProvider.setCustomParameters({ prompt: 'select_account' });

    firebaseState = {
      ready: true,
      app,
      db,
      auth,
      googleProvider,
      config: cfg
    };

    if (typeof window !== 'undefined') {
      void testConnection();
    }
    return firebaseState;
  })();

  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

export function getFirebase() {
  return firebaseState;
}

export {
  onAuthStateChanged,
  signInWithPopup,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updateProfile,
  sendPasswordResetEmail,
  signOut
};
