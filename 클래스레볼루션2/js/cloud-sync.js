// 클래스레볼루션2 통합 Firebase Firestore 동기화(cr2Classes)
// - 모든 학급 서버 데이터(명단·계정·자리배치·점수·이력·체크표·뽑기·과제·제출물·사이버방·첨부파일) 100% Firestore 지원
// - 대용량 상태 및 첨부파일(PDF·문서·이미지) 자동 청크 분할 저장 (구글 드라이브 없이도 모든 파일 업로드·열람 가능, 드라이브는 선택 옵션)

const FIREBASE_SDK = 'https://www.gstatic.com/firebasejs/11.10.0';
const REQUIRED_KEYS = ['apiKey', 'authDomain', 'projectId', 'appId'];
const STUDENT_HASH_PREFIX = 'CR2S.';
const FIRESTORE_CHUNK_CHARS = 650000; // Firestore 1MB 문서 한도 대비 안전한 Base64/JSON 청크 크기
const FS_ASSET_SCHEME = 'fsasset://';

/** 기본 연결 Firebase 프로젝트 설정 (class-score-cr2-2026) */
export const DEFAULT_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyCX-OQkeyupFMzAY-wXFqs0WXPMnJsz4TQ',
  authDomain: 'class-score-cr2-2026.firebaseapp.com',
  projectId: 'class-score-cr2-2026',
  storageBucket: 'class-score-cr2-2026.firebasestorage.app',
  messagingSenderId: '823063874831',
  appId: '1:823063874831:web:3b802292811dc45f27827a',
};
export const DEFAULT_CLASS_ID = 'cr2_main_class';

/** 선택 사항: 교사가 원할 때 구글 드라이브로도 저장할 수 있는 Apps Script 템플릿 */
export const GOOGLE_APPS_SCRIPT_TEMPLATE = `// 클래스레볼루션2 - 구글 드라이브 과제 파일 저장 브리지 (선택 사항)
function getOrCreateFolder_(parent, name) {
  var safeName = String(name || '클래스레볼루션2').replace(/[\\\\/:*?"<>|]/g, '_').trim() || '클래스레볼루션2';
  var it = parent.getFoldersByName(safeName);
  return it.hasNext() ? it.next() : parent.createFolder(safeName);
}

function doGet(e) {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: true, service: 'ClassRevolution2-DriveBridge' }))
    .setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  try {
    var payload = JSON.parse(e.postData.contents);
    if (payload.action === 'ping') {
      var root = getOrCreateFolder_(DriveApp.getRootFolder(), payload.folderName || '클래스레볼루션2');
      return ContentService
        .createTextOutput(JSON.stringify({ ok: true, folderId: root.getId(), folderUrl: root.getUrl(), folderName: root.getName() }))
        .setMimeType(ContentService.MimeType.JSON);
    }

    var rootFolder = getOrCreateFolder_(DriveApp.getRootFolder(), payload.folderName || '클래스레볼루션2');
    var subFolder = payload.subFolder ? getOrCreateFolder_(rootFolder, payload.subFolder) : rootFolder;

    var bytes = Utilities.base64Decode(payload.base64);
    var mimeType = payload.mimeType || 'application/octet-stream';
    var fileName = String(payload.fileName || ('file_' + Date.now())).replace(/[\\\\/:*?"<>|]/g, '_');
    var blob = Utilities.newBlob(bytes, mimeType, fileName);
    var file = subFolder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);

    var id = file.getId();
    return ContentService
      .createTextOutput(JSON.stringify({
        ok: true,
        fileId: id,
        name: file.getName(),
        mimeType: mimeType,
        size: bytes.length,
        viewUrl: 'https://drive.google.com/file/d/' + id + '/view',
        downloadUrl: 'https://drive.google.com/uc?export=download&id=' + id,
        thumbnailUrl: 'https://drive.google.com/thumbnail?id=' + id + '&sz=w1200'
      }))
      .setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService
      .createTextOutput(JSON.stringify({ ok: false, error: String(err) }))
      .setMimeType(ContentService.MimeType.JSON);
  }
}`;

/** Firebase 설정 텍스트/객체 파싱 */
export function parseFirebaseConfig(source) {
  let input;
  if (typeof source === 'object' && source) {
    input = source;
  } else {
    const raw = String(source || '').trim();
    try {
      input = JSON.parse(raw);
    } catch {
      input = {};
      for (const key of REQUIRED_KEYS) {
        const m = new RegExp(`(?:^|[,{\\s])["']?${key}["']?\\s*:\\s*["']([^"'\\s]+)["']`).exec(raw);
        if (m) input[key] = m[1];
      }
    }
  }
  if (!REQUIRED_KEYS.every((k) => typeof input?.[k] === 'string' && /^[a-z0-9_.:-]{1,180}$/i.test(input[k]))) {
    throw new Error('Firebase 설정에서 apiKey, authDomain, projectId, appId를 확인해 주세요.');
  }
  return Object.fromEntries(REQUIRED_KEYS.map((k) => [k, input[k]]));
}

/** 관리페이지 종속 학생 접속 URL 생성 (student.html#CR2S.{...}) */
export function buildStudentConnectUrl(firebaseConfig, classId, currentHref = location.href) {
  const url = new URL('student.html', currentHref);
  if (firebaseConfig && classId) {
    const json = JSON.stringify({ config: parseFirebaseConfig(firebaseConfig), classId });
    const b64 = btoa(unescape(encodeURIComponent(json)))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replace(/=+$/, '');
    url.hash = STUDENT_HASH_PREFIX + b64;
  } else {
    url.hash = '';
  }
  return url.href;
}

/** 학생페이지 URL 해시에서 서버 연결 정보 복원 */
export function parseStudentConnectHash(hashStr = location.hash) {
  const raw = String(hashStr || '').replace(/^#/, '').trim();
  if (!raw.startsWith(STUDENT_HASH_PREFIX)) return null;
  try {
    const b64 = raw.slice(STUDENT_HASH_PREFIX.length).replaceAll('-', '+').replaceAll('_', '/');
    const json = decodeURIComponent(escape(atob(b64)));
    const parsed = JSON.parse(json);
    if (!parsed?.classId || !parsed?.config) return null;
    return {
      config: parseFirebaseConfig(parsed.config),
      classId: String(parsed.classId),
    };
  } catch {
    return null;
  }
}

/** 이미지 파일을 경량 DataURL로 압축 */
export function compressImageToDataUrl(file, maxWidth = 1280, quality = 0.78) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('파일을 읽지 못했습니다.'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => resolve(String(reader.result || ''));
      img.onload = () => {
        const scale = Math.min(1, maxWidth / img.width);
        const w = Math.max(1, Math.round(img.width * scale));
        const h = Math.max(1, Math.round(img.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

function fileToBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('파일 변환에 실패했습니다.'));
    reader.onload = () => {
      const res = String(reader.result || '');
      const idx = res.indexOf(',');
      resolve(idx >= 0 ? res.slice(idx + 1) : res);
    };
    reader.readAsDataURL(file);
  });
}

function splitStringChunks(str, size = FIRESTORE_CHUNK_CHARS) {
  const chunks = [];
  for (let i = 0; i < str.length; i += size) {
    chunks.push(str.slice(i, i + size));
  }
  return chunks.length > 0 ? chunks : [''];
}

/** Firestore가 거부하는 undefined 및 중첩 배열을 안전하게 정제 */
function sanitizeForFirestore(val) {
  if (val === undefined) return null;
  if (val === null || typeof val !== 'object') return val;
  if (Array.isArray(val)) {
    return val.map((item) => {
      if (Array.isArray(item)) return JSON.stringify(item);
      return sanitizeForFirestore(item);
    });
  }
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    if (v === undefined) continue;
    out[k] = sanitizeForFirestore(v);
  }
  return out;
}

function packSubmissionForFirestore(submission, assignmentId, studentId) {
  const copy = sanitizeForFirestore({
    ...submission,
    assignmentId,
    studentId,
    updatedAt: Date.now(),
  });
  if (submission?.worksheetData && typeof submission.worksheetData === 'object') {
    copy.worksheetData = JSON.stringify(submission.worksheetData);
  }
  return copy;
}

function unpackSubmissionFromFirestore(docData) {
  if (!docData || typeof docData !== 'object') return docData;
  const out = { ...docData };
  if (typeof out.worksheetData === 'string' && out.worksheetData) {
    try { out.worksheetData = JSON.parse(out.worksheetData); } catch {}
  }
  return out;
}

/** 구글 드라이브 Apps Script 웹앱 연결 테스트 (선택 기능) */
export async function testDriveBridge(bridgeUrl, folderName = '클래스레볼루션2') {
  const url = String(bridgeUrl || '').trim();
  if (!/^https:\/\/script\.google\.com\/macros\/s\/.+\/exec/i.test(url)) {
    throw new Error('올바른 Google Apps Script 웹 앱 URL(https://script.google.com/macros/s/.../exec)을 입력해 주세요.');
  }
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ action: 'ping', folderName }),
  });
  const data = await resp.json();
  if (!data?.ok) throw new Error(data?.error || '구글 드라이브 연결 테스트에 실패했습니다.');
  return data;
}

// ---------- Firebase Firestore 런타임 연결 관리자 ----------

let fbRuntime = null; // { fs, db, config, classId, unsubs: [], clientTag }
let studentRtRef = null; // 학생 페이지의 활성 Firestore 런타임 참조 (파일 업로드/다운로드용)
const CLIENT_TAG_STORAGE_KEY = 'cr2_teacher_client_tag_v1';
function resolvePersistentClientTag() {
  const generated = `cr2-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
  try {
    const existing = sessionStorage.getItem(CLIENT_TAG_STORAGE_KEY);
    if (existing && /^cr2-[a-z0-9-]+$/i.test(existing)) return existing;
    sessionStorage.setItem(CLIENT_TAG_STORAGE_KEY, generated);
  } catch {}
  return generated;
}
const LOCAL_CLIENT_TAG = resolvePersistentClientTag();
let inFlightTeacherSyncCount = 0;
let pendingLocalMutationAt = 0;
let initialHandshakeDone = false;
let lastKnownServerRev = 0;
const resolvedAssetBlobUrls = new Map();

/** 로컬 상태 변경이 발생했음을 즉시 기록해 업로드 완료 전 구버전 원격 스냅샷 역전 덮어쓰기를 차단 */
export function markLocalTeacherMutation(updatedAt = Date.now()) {
  pendingLocalMutationAt = Math.max(pendingLocalMutationAt, Number(updatedAt) || Date.now());
}

/** 초기 서버 핸드셰이크(서버 데이터 우선 확인) 완료 여부 제어 — 완료 전에는 절대 자동 푸시 금지 */
export function setCloudHandshakeDone(done, serverRev = 0) {
  initialHandshakeDone = Boolean(done);
  if (Number.isFinite(Number(serverRev)) && Number(serverRev) > 0) {
    lastKnownServerRev = Math.max(lastKnownServerRev, Math.trunc(Number(serverRev)));
  }
}

export function isCloudReadyForPush() {
  return Boolean(fbRuntime && fbRuntime.db && fbRuntime.classId && initialHandshakeDone);
}

export function getLastKnownServerRev() {
  return lastKnownServerRev;
}

async function loadFirebaseRuntime(config, appSuffix = 'teacher') {
  const parsed = parseFirebaseConfig(config);
  const [appMod, authMod, fsMod] = await Promise.all([
    import(`${FIREBASE_SDK}/firebase-app.js`),
    import(`${FIREBASE_SDK}/firebase-auth.js`),
    import(`${FIREBASE_SDK}/firebase-firestore.js`),
  ]);
  const appName = `cr2-${appSuffix}-${parsed.projectId}-${parsed.appId}`;
  const app = appMod.getApps().find((a) => a.name === appName) || appMod.initializeApp(parsed, appName);
  const auth = authMod.getAuth(app);
  await auth.authStateReady();
  if (!auth.currentUser) {
    await authMod.signInAnonymously(auth).catch(() => {});
  }
  const db = fsMod.getFirestore(app);
  return { fs: fsMod, db, config: parsed, auth };
}

function getActiveFirestoreContext() {
  if (fbRuntime?.db && fbRuntime?.classId) return fbRuntime;
  if (studentRtRef?.db && studentRtRef?.classId) return studentRtRef;
  return null;
}

export function isCloudConnected() {
  return Boolean(fbRuntime && fbRuntime.db && fbRuntime.classId);
}

export function getCloudInfo() {
  return fbRuntime ? { classId: fbRuntime.classId, projectId: fbRuntime.config.projectId } : null;
}

export function disconnectCloud() {
  initialHandshakeDone = false;
  lastKnownServerRev = 0;
  if (fbRuntime?.unsubs) {
    for (const u of fbRuntime.unsubs) {
      try { u(); } catch {}
    }
  }
  fbRuntime = null;
}

/**
 * 파일을 Firestore 청크 스토리지(cr2Classes/{classId}/fileAssets/{assetId})에 직접 저장
 * 구글 드라이브 없이도 이미지·PDF·문서를 모두 파이어스토어에 보관 가능
 */
export async function uploadFileToFirestore(file, finalName = '') {
  const ctx = getActiveFirestoreContext();
  if (!ctx) throw new Error('Firestore 서버가 연결되어 있지 않습니다.');
  if (file.size > 15 * 1024 * 1024) {
    throw new Error('Firestore 직접 저장 파일 크기는 최대 15MB까지 지원합니다.');
  }

  let mimeType = file.type || 'application/octet-stream';
  let base64 = '';
  let thumbnailUrl = '';

  if (mimeType.startsWith('image/')) {
    const thumbDataUrl = await compressImageToDataUrl(file, 480, 0.7);
    thumbnailUrl = thumbDataUrl;
    const optimized = await compressImageToDataUrl(file, 1600, 0.82);
    const commaIdx = optimized.indexOf(',');
    base64 = commaIdx >= 0 ? optimized.slice(commaIdx + 1) : optimized;
    mimeType = 'image/jpeg';
  } else {
    base64 = await fileToBase64(file);
  }

  const assetId = `ast_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const chunks = splitStringChunks(base64, FIRESTORE_CHUNK_CHARS);
  const { fs, db, classId } = ctx;

  for (let i = 0; i < chunks.length; i++) {
    const chunkRef = fs.doc(db, 'cr2Classes', classId, 'fileAssets', assetId, 'chunks', String(i).padStart(4, '0'));
    await fs.setDoc(chunkRef, {
      index: i,
      data: chunks[i],
    });
  }

  const assetRef = fs.doc(db, 'cr2Classes', classId, 'fileAssets', assetId);
  const safeName = finalName || file.name || `file_${Date.now()}`;
  await fs.setDoc(assetRef, {
    assetId,
    name: safeName,
    mimeType,
    size: file.size,
    chunkCount: chunks.length,
    createdAt: Date.now(),
  });

  const fsUri = `${FS_ASSET_SCHEME}${assetId}`;
  return {
    storage: 'firestore',
    fileId: assetId,
    name: safeName,
    mimeType,
    size: file.size,
    viewUrl: thumbnailUrl || fsUri,
    downloadUrl: fsUri,
    thumbnailUrl: thumbnailUrl || '',
  };
}

/** fsasset://{assetId} 주소를 실제 브라우저 열람/다운로드용 Blob URL로 복원 */
export async function resolveFirestoreAssetUrl(urlOrAssetId) {
  const raw = String(urlOrAssetId || '');
  if (!raw.startsWith(FS_ASSET_SCHEME)) return raw;
  const assetId = raw.slice(FS_ASSET_SCHEME.length).trim();
  if (!assetId) return '';
  if (resolvedAssetBlobUrls.has(assetId)) return resolvedAssetBlobUrls.get(assetId);

  const ctx = getActiveFirestoreContext();
  if (!ctx) throw new Error('서버에 연결되어 있지 않아 파일을 불러올 수 없습니다.');
  const { fs, db, classId } = ctx;
  const assetSnap = await fs.getDoc(fs.doc(db, 'cr2Classes', classId, 'fileAssets', assetId));
  if (!assetSnap.exists()) throw new Error('서버에서 원본 파일을 찾을 수 없습니다.');
  const meta = assetSnap.data();

  const chunkCol = fs.collection(db, 'cr2Classes', classId, 'fileAssets', assetId, 'chunks');
  const chunkSnap = await fs.getDocs(chunkCol);
  const ordered = [];
  chunkSnap.forEach((d) => ordered.push(d.data()));
  ordered.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
  const fullB64 = ordered.map((c) => c.data || '').join('');

  const bin = atob(fullB64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: meta.mimeType || 'application/octet-stream' });
  const blobUrl = URL.createObjectURL(blob);
  resolvedAssetBlobUrls.set(assetId, blobUrl);
  return blobUrl;
}

/**
 * 과제 사진/파일 업로드:
 * 1순위: 구글 드라이브 브리지 설정 시 드라이브 저장
 * 2순위: Firestore 연결 시 모든 파일(이미지·PDF·문서)을 Firestore 청크 스토리지에 직접 저장!
 * 3순위: 로컬 오프라인 모드 시 DataURL 인라인 저장
 */
export async function uploadFileToDrive({ bridgeUrl, folderName = '클래스레볼루션2', assignmentTitle = '공통', studentLabel = '', file }) {
  if (!file) throw new Error('업로드할 파일이 없습니다.');
  const cleanUrl = String(bridgeUrl || '').trim();
  const safePrefix = studentLabel ? `${studentLabel}_` : '';
  const finalName = `${safePrefix}${file.name || `file_${Date.now()}`}`;

  if (cleanUrl && /^https:\/\/script\.google\.com\/macros\/s\/.+\/exec/i.test(cleanUrl)) {
    if (file.size > 20 * 1024 * 1024) {
      throw new Error('파일 크기는 최대 20MB까지 업로드할 수 있습니다.');
    }
    const base64 = await fileToBase64(file);
    const resp = await fetch(cleanUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({
        action: 'upload',
        folderName: folderName || '클래스레볼루션2',
        subFolder: assignmentTitle || '과제',
        fileName: finalName,
        mimeType: file.type || 'application/octet-stream',
        base64,
      }),
    });
    const data = await resp.json();
    if (!data?.ok) throw new Error(data?.error || '구글 드라이브 업로드에 실패했습니다.');
    return {
      storage: 'gdrive',
      fileId: data.fileId,
      name: data.name || finalName,
      mimeType: data.mimeType || file.type || 'application/octet-stream',
      size: data.size || file.size,
      viewUrl: data.viewUrl,
      downloadUrl: data.downloadUrl,
      thumbnailUrl: data.thumbnailUrl || data.viewUrl,
    };
  }

  // Firestore가 연결되어 있으면 이미지·PDF·문서 모두 Firestore에 저장!
  if (getActiveFirestoreContext()) {
    return uploadFileToFirestore(file, finalName);
  }

  // 로컬 오프라인 모드 폴백
  if (file.type && file.type.startsWith('image/')) {
    const dataUrl = await compressImageToDataUrl(file, 1100, 0.72);
    return {
      storage: 'inline',
      fileId: '',
      name: finalName,
      mimeType: 'image/jpeg',
      size: Math.round(dataUrl.length * 0.75),
      viewUrl: dataUrl,
      downloadUrl: dataUrl,
      thumbnailUrl: dataUrl,
    };
  }

  const base64 = await fileToBase64(file);
  const dataUrl = `data:${file.type || 'application/octet-stream'};base64,${base64}`;
  return {
    storage: 'inline',
    fileId: '',
    name: finalName,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
    viewUrl: dataUrl,
    downloadUrl: dataUrl,
    thumbnailUrl: '',
  };
}

/** 교사용 앱 Firebase 연결 및 실시간 제출물·셀프체크·사이버세션·원격 교사 상태 구독 */
export async function connectTeacherCloud(firebaseConfig, classId, { onRemoteSubmissions = null, onRemoteTeacherState = null } = {}) {
  disconnectCloud();
  const rt = await loadFirebaseRuntime(firebaseConfig, 'teacher');
  const cid = String(classId || '').trim() || `cls_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  fbRuntime = { ...rt, classId: cid, unsubs: [], clientTag: LOCAL_CLIENT_TAG };

  if (typeof onRemoteSubmissions === 'function') {
    const subCol = rt.fs.collection(rt.db, 'cr2Classes', cid, 'submissions');
    const unsub = rt.fs.onSnapshot(subCol, (snap) => {
      const grouped = {};
      snap.forEach((docSnap) => {
        const d = unpackSubmissionFromFirestore(docSnap.data());
        if (!d?.assignmentId || !d?.studentId) return;
        if (!grouped[d.assignmentId]) grouped[d.assignmentId] = {};
        grouped[d.assignmentId][d.studentId] = d;
      });
      onRemoteSubmissions(grouped);
    }, (err) => {
      console.warn('[CR2 Cloud] submissions listener error:', err);
    });
    fbRuntime.unsubs.push(unsub);
  }

  const scCol = rt.fs.collection(rt.db, 'cr2Classes', cid, 'selfCheckEntries');
  const unsubSc = rt.fs.onSnapshot(scCol, (snap) => {
    const entries = {};
    snap.forEach((docSnap) => {
      const d = docSnap.data();
      if (!d?.checkId || !d?.studentId) return;
      if (!entries[d.checkId]) entries[d.checkId] = {};
      entries[d.checkId][d.studentId] = d.value;
    });
    window.dispatchEvent(new CustomEvent('class123:remote-selfchecks', { detail: entries }));
  }, () => {});
  fbRuntime.unsubs.push(unsubSc);

  const cyberCol = rt.fs.collection(rt.db, 'cr2Classes', cid, 'cyberSessions');
  const unsubCyber = rt.fs.onSnapshot(cyberCol, (snap) => {
    const sessions = {};
    snap.forEach((docSnap) => {
      const d = docSnap.data();
      if (!d?.studentId) return;
      sessions[d.studentId] = d;
    });
    window.dispatchEvent(new CustomEvent('class123:remote-cyber', { detail: sessions }));
  }, () => {});
  fbRuntime.unsubs.push(unsubCyber);

  // 다른 교사 PC에서 저장한 전체 학급 상태 실시간 감지
  // (최초 연결 시의 초기 스냅샷은 initTeacherCloudAutoConnect / 수동 연결 핸드셰이크에서 타임스탬프·수정여부 검증 후 처리하므로 레이스 방지를 위해 건너뜀)
  const fullRef = rt.fs.doc(rt.db, 'cr2Classes', cid, 'teacherState', 'full');
  let isInitialSnapshot = true;
  const unsubFull = rt.fs.onSnapshot(fullRef, async (snap) => {
    if (isInitialSnapshot) {
      isInitialSnapshot = false;
      return;
    }
    if (!snap.exists()) return;
    if (inFlightTeacherSyncCount > 0) return;
    const meta = snap.data();
    if (!meta || meta.clientTag === LOCAL_CLIENT_TAG) return;
    const remoteStamp = Number(meta.updatedAt || 0);
    if (pendingLocalMutationAt > 0 && remoteStamp > 0 && remoteStamp <= pendingLocalMutationAt) {
      return;
    }
    if (typeof onRemoteTeacherState === 'function') {
      try {
        const restored = await pullTeacherStateFromCloud();
        if (restored && inFlightTeacherSyncCount === 0) {
          onRemoteTeacherState(restored, remoteStamp);
        }
      } catch (e) {
        console.warn('[CR2 Cloud] remote teacher state pull skipped:', e);
      }
    }
  }, () => {});
  fbRuntime.unsubs.push(unsubFull);

  return cid;
}

/** 교사 전체 학급 상태(모든 설정·자리배치·이력·체크표·도구·과제·사이버방)를 Firestore에 동기화 */
export async function syncTeacherStateToCloud(state) {
  if (!isCloudReadyForPush() || !state) return null;
  const { fs, db, classId } = fbRuntime;
  const now = Math.max(Date.now(), Number(state.updatedAt) || 0);
  const nextRev = Math.max(lastKnownServerRev, Math.trunc(Number(state.cloudRev) || 0)) + 1;
  pendingLocalMutationAt = Math.max(pendingLocalMutationAt, now);
  inFlightTeacherSyncCount++;
  try {

  // 1) 학생 대시보드가 구독하는 공개 요약 문서 (cr2Classes/{classId})
  // 과제 중 무거운 워크시트 이미지 페이지도 학생이 봐야 하므로 포함하되, 총량이 800KB를 넘지 않게 안전 직렬화
  const publicStudents = (state.students || [])
    .filter((s) => !s.trashed)
    .map((s) => ({
      id: s.id,
      number: s.number,
      name: s.name,
      gender: s.gender || 'F',
      avatarId: s.avatarId,
      groupId: s.groupId,
      seatIndex: s.seatIndex ?? 0,
      positive: s.positive,
      negative: s.negative,
      score: s.score,
      absent: Boolean(s.absent),
      loginId: s.loginId || '',
      loginPw: s.loginPw || '',
      loginEnabled: s.loginEnabled !== false,
    }));

  const classRef = fs.doc(db, 'cr2Classes', classId);
  await fs.setDoc(classRef, sanitizeForFirestore({
    className: state.classInfo?.name || '우리 반',
    motto: state.classInfo?.motto || '',
    starsPerEgg: Math.max(5, Number(state.classInfo?.starsPerEgg) || 10),
    driveBridgeUrl: state.cloudConfig?.driveBridgeUrl || '',
    driveFolderName: state.cloudConfig?.driveFolderName || '클래스레볼루션2',
    students: publicStudents,
    groups: Array.isArray(state.groups)
      ? state.groups.map((g) => ({
          id: g.id,
          name: g.name,
          order: g.order ?? 0,
          x: Number.isFinite(g.x) ? g.x : null,
          y: Number.isFinite(g.y) ? g.y : null,
          cols: g.cols ?? null,
          rows: g.rows ?? null,
          disabledSlots: Array.isArray(g.disabledSlots) ? g.disabledSlots : [],
          labelSide: g.labelSide === 'top' ? 'top' : 'bottom',
        }))
      : [],
    growth: state.growth
      ? {
          eggs: Number(state.growth.eggs) || 0,
          specialEggs: Number(state.growth.specialEggs) || 0,
          pendingTrailCount: Array.isArray(state.growth.pendingTrail) ? state.growth.pendingTrail.length : 0,
          goals: Array.isArray(state.growth.goals) ? state.growth.goals : [],
        }
      : { eggs: 0, specialEggs: 0, pendingTrailCount: 0, goals: [] },
    wbScoreboard: state.wbScoreboard
      ? {
          baseGroupMode: state.wbScoreboard.baseGroupMode === 'avg' ? 'avg' : 'sum',
          specialGroupScores: state.wbScoreboard.specialGroupScores || {},
        }
      : { baseGroupMode: 'sum', specialGroupScores: {} },
    assignments: Array.isArray(state.assignments) ? state.assignments : [],
    selfChecks: Array.isArray(state.selfChecks) ? state.selfChecks : [],
    cyberRoom: state.cyberRoom || null,
    updatedAt: now,
  }), { merge: true });

  // 2) 교사용 전체 원본 상태 (체크표·이력·점수카드·룰렛/사다리 세트·자리배치·휴지통 학생 등 100% 전체)
  // submissions는 서브컬렉션(cr2Classes/{classId}/submissions)에 개별 저장되므로 중복 제외 후 청크 저장
  const snapshotCopy = {
    schemaVersion: state.schemaVersion || 1,
    updatedAt: now,
    cloudRev: nextRev,
    userModified: Boolean(state.userModified),
    classInfo: state.classInfo,
    uiPrefs: state.uiPrefs,
    students: state.students,
    groups: state.groups,
    growth: state.growth,
    reasons: state.reasons,
    history: (state.history || []).slice(0, 500),
    checklist: state.checklist,
    tools: state.tools,
    assignments: state.assignments,
    selfChecks: state.selfChecks,
    cyberRoom: state.cyberRoom,
    wbScoreboard: state.wbScoreboard,
  };
  const serialized = JSON.stringify(snapshotCopy);
  const fullRef = fs.doc(db, 'cr2Classes', classId, 'teacherState', 'full');

  if (serialized.length <= FIRESTORE_CHUNK_CHARS) {
    await fs.setDoc(fullRef, {
      chunked: false,
      chunkCount: 0,
      payload: serialized,
      clientTag: LOCAL_CLIENT_TAG,
      updatedAt: now,
    });
  } else {
    const chunks = splitStringChunks(serialized, FIRESTORE_CHUNK_CHARS);
    for (let i = 0; i < chunks.length; i++) {
      const cRef = fs.doc(db, 'cr2Classes', classId, 'teacherState', 'full', 'chunks', String(i).padStart(4, '0'));
      await fs.setDoc(cRef, { index: i, data: chunks[i] });
    }
    await fs.setDoc(fullRef, {
      chunked: true,
      chunkCount: chunks.length,
      payload: '',
      clientTag: LOCAL_CLIENT_TAG,
      updatedAt: now,
    });
  }
  lastKnownServerRev = Math.max(lastKnownServerRev, nextRev);
  return { classId, rev: nextRev, updatedAt: now };
  } finally {
    inFlightTeacherSyncCount = Math.max(0, inFlightTeacherSyncCount - 1);
  }
}

/** Firestore에 저장된 교사 전체 학급 상태를 불러와 복원용 객체로 반환 */
export async function pullTeacherStateFromCloud() {
  if (!isCloudConnected()) return null;
  const { fs, db, classId } = fbRuntime;
  const fullRef = fs.doc(db, 'cr2Classes', classId, 'teacherState', 'full');
  const snap = await fs.getDoc(fullRef);
  if (!snap.exists()) return null;
  const data = snap.data();
  let jsonStr = '';
  if (data.chunked && Number(data.chunkCount) > 0) {
    const cSnap = await fs.getDocs(fs.collection(db, 'cr2Classes', classId, 'teacherState', 'full', 'chunks'));
    const list = [];
    cSnap.forEach((d) => list.push(d.data()));
    list.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    jsonStr = list.slice(0, Number(data.chunkCount)).map((x) => x.data || '').join('');
  } else {
    jsonStr = data.payload || '';
  }
  if (!jsonStr) return null;
  const parsed = JSON.parse(jsonStr);
  if (parsed && typeof parsed === 'object') {
    if (!parsed.updatedAt && data.updatedAt) {
      parsed.updatedAt = Number(data.updatedAt) || 0;
    }
    const rRev = Math.max(0, Math.trunc(Number(parsed.cloudRev || 0)));
    if (rRev > lastKnownServerRev) {
      lastKnownServerRev = rRev;
    }
  }
  return parsed;
}

/** 단일 제출물(학생 제출 또는 교사 채점/피드백)을 Firestore에 저장 */
export async function pushSubmissionToCloud(assignmentId, studentId, submission) {
  if (!isCloudConnected()) return;
  const { fs, db, classId } = fbRuntime;
  const docId = `${assignmentId}__${studentId}`;
  const ref = fs.doc(db, 'cr2Classes', classId, 'submissions', docId);
  await fs.setDoc(ref, packSubmissionForFirestore(submission, assignmentId, studentId), { merge: true });
}

/** 학생페이지 전용: 전달받은 Firebase 설정·학급코드로 자동 연결 및 실시간 구독 */
export async function connectStudentCloud(firebaseConfig, classId, { onClassUpdate, onSubmissionsUpdate }) {
  const rt = await loadFirebaseRuntime(firebaseConfig, 'student');
  studentRtRef = { ...rt, classId };
  const unsubs = [];

  const classRef = rt.fs.doc(rt.db, 'cr2Classes', classId);
  unsubs.push(rt.fs.onSnapshot(classRef, (snap) => {
    if (snap.exists() && typeof onClassUpdate === 'function') {
      onClassUpdate(snap.data());
    }
  }));

  const subCol = rt.fs.collection(rt.db, 'cr2Classes', classId, 'submissions');
  unsubs.push(rt.fs.onSnapshot(subCol, (snap) => {
    const grouped = {};
    snap.forEach((docSnap) => {
      const d = unpackSubmissionFromFirestore(docSnap.data());
      if (!d?.assignmentId || !d?.studentId) return;
      if (!grouped[d.assignmentId]) grouped[d.assignmentId] = {};
      grouped[d.assignmentId][d.studentId] = d;
    });
    if (typeof onSubmissionsUpdate === 'function') onSubmissionsUpdate(grouped);
  }));

  return {
    saveSubmission: async (assignmentId, studentId, submission) => {
      const docId = `${assignmentId}__${studentId}`;
      const ref = rt.fs.doc(rt.db, 'cr2Classes', classId, 'submissions', docId);
      await rt.fs.setDoc(ref, packSubmissionForFirestore(submission, assignmentId, studentId), { merge: true });
    },
    saveSelfCheckEntry: async (checkId, studentId, value) => {
      const docId = `${checkId}__${studentId}`;
      const ref = rt.fs.doc(rt.db, 'cr2Classes', classId, 'selfCheckEntries', docId);
      await rt.fs.setDoc(ref, {
        checkId,
        studentId,
        value,
        updatedAt: Date.now(),
      }, { merge: true });
    },
    saveCyberSession: async (studentId, payload) => {
      const ref = rt.fs.doc(rt.db, 'cr2Classes', classId, 'cyberSessions', studentId);
      await rt.fs.setDoc(ref, {
        studentId,
        ...payload,
        updatedAt: Date.now(),
      }, { merge: true });
    },
    disconnect: () => {
      studentRtRef = null;
      for (const u of unsubs) { try { u(); } catch {} }
    },
  };
}
