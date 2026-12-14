// 로컬 IndexedDB 저장소 + 다중 탭 실시간 동기화 + JSON 백업/복원
import { DEFAULT_FIREBASE_CONFIG, DEFAULT_CLASS_ID } from './cloud-sync.js';

const DB_NAME = 'Class123RestoredDB';
const DB_VERSION = 1;
const STORE_NAME = 'appState';
const STATE_KEY = 'main';
const FALLBACK_LS_KEY = 'class123_restored_state_v1';
const CHANNEL_NAME = 'class123-restored-sync-v1';

const TAB_ID = `tab-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

export function padAvatarId(num) {
  const n = Math.max(1, Math.min(70, Number(num) || 1));
  return String(n).padStart(3, '0');
}

export function getStillAvatarUrl(avatarId) {
  return `assets/avatars/still/avatar_${padAvatarId(avatarId)}_000.png`;
}

export function getFxAvatarUrl(avatarId) {
  return `assets/avatars/fx/avatar_${padAvatarId(avatarId)}_400.png`;
}

export function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function uid(prefix = 'id') {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

const SAMPLE_DEFAULT_NAMES = [
  '김하늘', '이도윤', '박서연', '최시우',
  '정지아', '강민준', '조은서', '윤예준',
  '장하은', '임주원', '한수아', '오건우',
  '서지유', '신현우', '권다은', '황선우',
  '안채원', '송유준', '전소율', '홍지호',
];

/** 저장된 상태가 초기 테스트 샘플(가상 학생 20명 + 그룹 1~5) 그대로인지, 교사가 실제로 수정한 학급 데이터인지 내용 기반으로 엄격 판별 */
export function hasRealClassData(data) {
  if (!data || typeof data !== 'object') return false;
  const sts = Array.isArray(data.students) ? data.students : [];
  const grps = Array.isArray(data.groups) ? data.groups : [];
  if (Array.isArray(data.assignments) && data.assignments.length > 0) return true;
  if (Array.isArray(data.selfChecks) && data.selfChecks.length > 0) return true;
  if (sts.length !== SAMPLE_DEFAULT_NAMES.length || grps.length !== 5) return true;
  for (let i = 0; i < SAMPLE_DEFAULT_NAMES.length; i++) {
    if (sts[i]?.id !== `st-${i + 1}` || sts[i]?.name !== SAMPLE_DEFAULT_NAMES[i] || sts[i]?.trashed) {
      return true;
    }
  }
  for (let i = 0; i < 5; i++) {
    if (grps[i]?.id !== `grp-${i + 1}` || grps[i]?.name !== `그룹 ${i + 1}`) {
      return true;
    }
  }
  if (Array.isArray(data.history) && data.history.length > 1) return true;
  if (data.classInfo?.name && data.classInfo.name !== '우리반 5기') return true;
  return false;
}

/** 저장된 상태가 초기 테스트 샘플 그대로인지 실제 교사가 수정한 데이터인지 판별 */
export function inferIsUserModified(data) {
  if (!data || typeof data !== 'object') return false;
  if (hasRealClassData(data)) return true;
  return false;
}

/** 초기 샘플 상태 생성 (개인정보 없는 가상 학생 20명 + 5개 모둠) */
export function createDefaultState() {
  const sampleNames = [
    ['김하늘', 'F'], ['이도윤', 'M'], ['박서연', 'F'], ['최시우', 'M'],
    ['정지아', 'F'], ['강민준', 'M'], ['조은서', 'F'], ['윤예준', 'M'],
    ['장하은', 'F'], ['임주원', 'M'], ['한수아', 'F'], ['오건우', 'M'],
    ['서지유', 'F'], ['신현우', 'M'], ['권다은', 'F'], ['황선우', 'M'],
    ['안채원', 'F'], ['송유준', 'M'], ['전소율', 'F'], ['홍지호', 'M'],
  ];

  const groups = [
    { id: 'grp-1', name: '그룹 1', order: 0 },
    { id: 'grp-2', name: '그룹 2', order: 1 },
    { id: 'grp-3', name: '그룹 3', order: 2 },
    { id: 'grp-4', name: '그룹 4', order: 3 },
    { id: 'grp-5', name: '그룹 5', order: 4 },
  ];

  const students = sampleNames.map(([name, gender], idx) => {
    const groupIdx = Math.floor(idx / 4);
    const seatIdx = idx % 4;
    const pos = 12 + ((idx * 5) % 15);
    const neg = idx % 4 === 0 ? 2 : 0;
    return {
      id: `st-${idx + 1}`,
      number: idx + 1,
      name,
      gender,
      avatarId: (idx % 70) + 1,
      groupId: groups[groupIdx].id,
      seatIndex: seatIdx,
      positive: pos,
      negative: neg,
      score: pos - neg,
      absent: false,
      trashed: false,
      loginId: `s${String(idx + 1).padStart(2, '0')}`,
      loginPw: '1234',
      loginEnabled: true,
    };
  });

  const today = todayIso();
  const sampleItems = [
    { id: 'chk-1', title: '공책 정리', type: 'symbol', color: '#f29038', memo: '배움 공책 확인', archived: false, order: 0 },
    { id: 'chk-2', title: '단원 평가', type: 'rating', color: '#6b86e8', memo: '1~5단계 수행 기록', archived: false, order: 1 },
    { id: 'chk-3', title: '과제 제출', type: 'check', color: '#39b3a2', memo: '', archived: false, order: 2 },
  ];

  const sampleEntries = {};
  sampleEntries[today] = {};
  students.slice(0, 8).forEach((s, i) => {
    sampleEntries[today][`${s.id}::chk-1`] = ['◎', '◎', '○', '○', '△', '◎', '○', '×'][i];
    sampleEntries[today][`${s.id}::chk-2`] = String(5 - (i % 4));
    if (i < 5) sampleEntries[today][`${s.id}::chk-3`] = true;
  });

  return {
    schemaVersion: 1,
    updatedAt: 0,
    cloudRev: 0,
    lastSyncedClassId: '',
    hasUnsyncedLocalEdits: false,
    editedWhileOffline: false,
    userModified: false,
    classInfo: {
      name: '우리반 5기',
      motto: '우리 반의 한 마디를 작성해주세요!',
      starsPerEgg: 10,
      soundEnabled: true,
    },
    uiPrefs: {
      showNumbers: true,
      showAvatars: true,
      seatShowAvatars: false,
      sortBy: 'number',
      scoreDisplayMode: 'net', // 'net'(쑥쑥점수) | 'pos'(으쓱점수) | 'neg'(머쓱점수) | 'both'(으쓱+머쓱)
      seatingReversed: false,
      showTreeOnStudents: true,
      listZoom: 1,
      seatZoom: 1,
    },
    students,
    groups,
    growth: {
      eggs: 8,
      specialEggs: 1,
      totalPositive: students.reduce((sum, s) => sum + s.positive, 0),
      totalNegative: students.reduce((sum, s) => sum + s.negative, 0),
      pendingTrail: [
        { studentId: 'st-1', name: '김하늘', avatarId: 1 },
        { studentId: 'st-3', name: '박서연', avatarId: 3 },
        { studentId: 'st-6', name: '강민준', avatarId: 6 },
      ],
      eggStacks: [],
      goals: [
        { id: 'goal-1', targetEggs: 10, reward: '학급 자유시간 20분' },
        { id: 'goal-2', targetEggs: 50, reward: '보드게임 파티' },
        { id: 'goal-3', targetEggs: 100, reward: '학급 영화관 데이' },
      ],
    },
    reasons: {
      positivePresets: [
        '발표를 멋지게 했어요',
        '친구를 따뜻하게 도와줬어요',
        '수업에 집중해서 참여했어요',
        '과제를 성실히 해왔어요',
        '정리정돈을 깔끔하게 했어요',
        '모둠 활동에 적극 협력했어요',
      ],
      negativePresets: [
        '수업 중 떠들었어요',
        '준비물을 챙기지 않았어요',
        '과제를 하지 않았어요',
        '친구와 다투었어요',
        '줄 서기 규칙을 어겼어요',
        '자리 정돈이 필요해요',
      ],
      recentPositive: ['발표를 멋지게 했어요', '수업에 집중해서 참여했어요'],
      recentNegative: ['수업 중 떠들었어요'],
      favoritesPositive: ['발표를 멋지게 했어요', '친구를 따뜻하게 도와줬어요'],
      favoritesNegative: ['수업 중 떠들었어요'],
      favoriteSets: [
        { id: 'fset-1', type: 'positive', points: 2, reason: '발표를 멋지게 했어요' },
      ],
    },
    history: [
      {
        id: uid('hist'),
        timestamp: Date.now() - 3600 * 1000,
        kind: 'score',
        delta: 2,
        reason: '발표를 멋지게 했어요',
        studentIds: ['st-1', 'st-3'],
        studentNames: ['김하늘', '박서연'],
        reverted: false,
      },
    ],
    checklist: {
      items: sampleItems,
      entriesByDate: sampleEntries,
    },
    tools: {
      pickedIds: [],
      rouletteItems: ['발표하기', '칠판 지우기', '우유 당번', '자유선택', '으쓱 +2점', '노래 한 소절'],
      rouletteSets: [
        {
          id: 'rset-default-1',
          title: '기본 활동 룰렛',
          items: ['발표하기', '칠판 지우기', '우유 당번', '자유선택', '으쓱 +2점', '노래 한 소절'],
          favorite: true,
          updatedAt: Date.now(),
        },
      ],
      ladderResults: ['당첨!', '통과', '통과', '보너스 +1', '통과', '발표왕'],
      ladderOrientation: 'horizontal', // 'horizontal' (좌우 이동) | 'vertical' (상하 이동)
      ladderHistory: [], // [{ id, timestamp, pairs: [{ name, result }] }]
      ladderSets: [
        {
          id: 'lset-default-1',
          title: '당첨!, 통과, 통과 외 3',
          items: ['당첨!', '통과', '통과', '보너스 +1', '통과', '발표왕'],
          favorite: true,
          updatedAt: Date.now(),
        },
      ],
    },
    assignments: [],
    submissions: {}, // { [assignmentId]: { [studentId]: Submission } }
    selfChecks: [], // 전자칠판 5열/10열 터치 셀프체크 & 학생 태블릿 퀘스트 목록
    cyberRoom: {
      globalAllowed: false, // 학급 전체 사이버지식정보방 기본 허용 여부
      studentAccess: {}, // { [studentId]: 'inherit' | 'allow' | 'block' }
      groupAccess: {}, // { [groupId]: 'inherit' | 'allow' | 'block' }
      coins: {}, // { [studentId]: number } 별도 사이버 코인 지갑
      exchangeRate: 1, // 으쓱 1점 -> 코인 환전 비율
      defaultPolicy: {
        entryCost: 0, // 입장 코인
        coinPerMin: 1, // 분당 차감 코인 (0 가능)
        timeLimitMin: 0, // 코인 관계없이 시간 제한(분, 0=무제한)
      },
      sites: [], // { id, title, category, url, entryCost, coinPerMin, timeLimitMin, strictSinglePage, enabled, createdAt }
      activeSessions: {}, // { [studentId]: { siteId, siteTitle, startedAt, lastPingAt } }
    },
    wbScoreboard: {
      displayMode: 'tree', // 'tree' (황금알 나무) | 'board6' (만능칠판 6.0 점수판)
      baseGroupMode: 'sum', // 'sum' (모둠원 합) | 'avg' (모둠원 평균, 소수점 이하 버림)
      specialGroupScores: {}, // { [groupId]: number } 교사 특별 모둠점수
      classLinkRate: null, // 모둠점수 -> 학급점수(황금알) 연계율 (null이면 현재 모둠 개수)
      specialPendingCarry: 0, // 특별 모둠점수 누적 잔여분
    },
    cloudConfig: {
      firebaseConfig: { ...DEFAULT_FIREBASE_CONFIG },
      classId: DEFAULT_CLASS_ID,
      manuallyDisconnected: false,
      driveBridgeUrl: '',
      driveFolderName: '클래스레볼루션2',
    },
  };
}

class AppStore {
  constructor() {
    this.db = null;
    this.state = null;
    this.wasFreshlyCreated = false;
    this.isApplyingCloud = false;
    this.isSystemSyncing = false;
    this.listeners = new Set();
    this.syncListeners = new Set();
    this.channel = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel(CHANNEL_NAME) : null;
    if (this.channel) {
      this.channel.onmessage = (ev) => this._onBroadcast(ev.data);
    }
    window.addEventListener('storage', (ev) => {
      if (ev.key === FALLBACK_LS_KEY && ev.newValue) {
        this._reloadFromStorage();
      }
    });
  }

  async init() {
    this.db = await this._openDB();
    const saved = await this._readDB();
    if (saved && saved.schemaVersion === 1 && Array.isArray(saved.students)) {
      this.wasFreshlyCreated = false;
      this.state = this._ensureShape(saved);
    } else {
      this.wasFreshlyCreated = true;
      this.state = createDefaultState();
      await this._writeDB(this.state);
    }
    return this.state;
  }

  _ensureShape(data) {
    const def = createDefaultState();
    const rawStudents = Array.isArray(data.students) ? data.students : def.students;
    const students = rawStudents.map((s, idx) => ({
      ...s,
      loginId: typeof s.loginId === 'string' && s.loginId.trim()
        ? s.loginId.trim()
        : `s${String(Number(s.number) || idx + 1).padStart(2, '0')}`,
      loginPw: typeof s.loginPw === 'string' ? s.loginPw : '1234',
      loginEnabled: s.loginEnabled !== false,
    }));
    const rawAssignments = Array.isArray(data.assignments) ? data.assignments : [];
    const activeForMigration = students
      .filter((s) => !s.trashed)
      .sort((a, b) => (a.number || 0) - (b.number || 0));
    const assignments = rawAssignments.map((asg) => {
      if (!asg || typeof asg !== 'object') return asg;
      // 기존에 targetStudentIds가 고정되지 않았던 구버전 과제도 현재 명단 기준으로 고정 스냅샷화
      const hasExplicitIds = Array.isArray(asg.targetStudentIds);
      const lockedIds = hasExplicitIds
        ? asg.targetStudentIds
        : activeForMigration.map((s) => s.id);
      const prevRosterMap = new Map(
        (Array.isArray(asg.assignedRoster) ? asg.assignedRoster : []).map((r) => [r.id, r])
      );
      const allById = new Map(students.map((s) => [s.id, s]));
      const assignedRoster = lockedIds.map((sid, idx) => {
        const cur = allById.get(sid);
        if (cur) {
          return {
            id: cur.id,
            number: cur.number,
            name: cur.name,
            gender: cur.gender || 'F',
            avatarId: cur.avatarId || 1,
            groupId: cur.groupId || null,
          };
        }
        return prevRosterMap.get(sid) || {
          id: sid,
          number: idx + 1,
          name: '삭제된 학생',
          gender: 'F',
          avatarId: 1,
          groupId: null,
        };
      });
      return {
        ...asg,
        targetLocked: true,
        targetStudentIds: lockedIds,
        assignedRoster,
      };
    });

    return {
      ...def,
      ...data,
      updatedAt: Number(data.updatedAt) || 0,
      cloudRev: Math.max(0, Math.trunc(Number(data.cloudRev) || 0)),
      lastSyncedClassId: typeof data.lastSyncedClassId === 'string' ? data.lastSyncedClassId : '',
      hasUnsyncedLocalEdits: Boolean(data.hasUnsyncedLocalEdits),
      editedWhileOffline: Boolean(data.editedWhileOffline),
      userModified: inferIsUserModified(data),
      students,
      classInfo: { ...def.classInfo, ...(data.classInfo || {}) },
      uiPrefs: { ...def.uiPrefs, ...(data.uiPrefs || {}) },
      growth: {
        ...def.growth,
        ...(data.growth || {}),
        pendingTrail: Array.isArray(data.growth?.pendingTrail) ? data.growth.pendingTrail : [],
        eggStacks: Array.isArray(data.growth?.eggStacks) ? data.growth.eggStacks : [],
        goals: Array.isArray(data.growth?.goals) ? data.growth.goals : [],
      },
      reasons: {
        ...def.reasons,
        ...(data.reasons || {}),
        positivePresets: Array.isArray(data.reasons?.positivePresets) ? data.reasons.positivePresets : def.reasons.positivePresets,
        negativePresets: Array.isArray(data.reasons?.negativePresets) ? data.reasons.negativePresets : def.reasons.negativePresets,
        recentPositive: Array.isArray(data.reasons?.recentPositive) ? data.reasons.recentPositive : [],
        recentNegative: Array.isArray(data.reasons?.recentNegative) ? data.reasons.recentNegative : [],
        favoritesPositive: Array.isArray(data.reasons?.favoritesPositive) ? data.reasons.favoritesPositive : def.reasons.favoritesPositive,
        favoritesNegative: Array.isArray(data.reasons?.favoritesNegative) ? data.reasons.favoritesNegative : def.reasons.favoritesNegative,
        favoriteSets: Array.isArray(data.reasons?.favoriteSets) ? data.reasons.favoriteSets : [],
      },
      checklist: {
        items: Array.isArray(data.checklist?.items) ? data.checklist.items : def.checklist.items,
        entriesByDate: data.checklist?.entriesByDate || {},
      },
      tools: { ...def.tools, ...(data.tools || {}) },
      history: Array.isArray(data.history) ? data.history : [],
      assignments,
      submissions: data.submissions && typeof data.submissions === 'object' ? data.submissions : {},
      selfChecks: Array.isArray(data.selfChecks) ? data.selfChecks : [],
      cyberRoom: {
        ...def.cyberRoom,
        ...(data.cyberRoom || {}),
        studentAccess: data.cyberRoom?.studentAccess && typeof data.cyberRoom.studentAccess === 'object' ? data.cyberRoom.studentAccess : {},
        groupAccess: data.cyberRoom?.groupAccess && typeof data.cyberRoom.groupAccess === 'object' ? data.cyberRoom.groupAccess : {},
        coins: data.cyberRoom?.coins && typeof data.cyberRoom.coins === 'object' ? data.cyberRoom.coins : {},
        defaultPolicy: { ...def.cyberRoom.defaultPolicy, ...(data.cyberRoom?.defaultPolicy || {}) },
        sites: Array.isArray(data.cyberRoom?.sites) ? data.cyberRoom.sites : [],
        activeSessions: data.cyberRoom?.activeSessions && typeof data.cyberRoom.activeSessions === 'object' ? data.cyberRoom.activeSessions : {},
      },
      wbScoreboard: {
        ...def.wbScoreboard,
        ...(data.wbScoreboard || {}),
        specialGroupScores: data.wbScoreboard?.specialGroupScores && typeof data.wbScoreboard.specialGroupScores === 'object'
          ? data.wbScoreboard.specialGroupScores
          : {},
      },
      cloudConfig: {
        ...def.cloudConfig,
        ...(data.cloudConfig || {}),
        firebaseConfig: data.cloudConfig?.manuallyDisconnected
          ? (data.cloudConfig?.firebaseConfig || null)
          : (data.cloudConfig?.firebaseConfig || { ...DEFAULT_FIREBASE_CONFIG }),
        classId: (data.cloudConfig?.classId || DEFAULT_CLASS_ID).trim() || DEFAULT_CLASS_ID,
        manuallyDisconnected: Boolean(data.cloudConfig?.manuallyDisconnected),
        driveFolderName: (data.cloudConfig?.driveFolderName || '클래스레볼루션2').trim() || '클래스레볼루션2',
      },
    };
  }

  _openDB() {
    return new Promise((resolve) => {
      if (typeof indexedDB === 'undefined') {
        resolve(null);
        return;
      }
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_NAME)) {
            db.createObjectStore(STORE_NAME);
          }
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  _readDB() {
    return new Promise((resolve) => {
      if (!this.db) {
        try {
          const raw = localStorage.getItem(FALLBACK_LS_KEY);
          resolve(raw ? JSON.parse(raw) : null);
        } catch {
          resolve(null);
        }
        return;
      }
      try {
        const tx = this.db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(STATE_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }

  _writeDB(state) {
    return new Promise((resolve) => {
      try {
        localStorage.setItem(FALLBACK_LS_KEY, JSON.stringify({ updatedAt: Date.now(), tabId: TAB_ID }));
      } catch {
        // 무시
      }
      if (!this.db) {
        try {
          localStorage.setItem(FALLBACK_LS_KEY, JSON.stringify(state));
        } catch {
          // 무시
        }
        resolve();
        return;
      }
      try {
        const tx = this.db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put(state, STATE_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }

  getState() {
    return this.state;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onRemoteSync(fn) {
    this.syncListeners.add(fn);
    return () => this.syncListeners.delete(fn);
  }

  /** 상태 변경 및 저장 + 타 탭 브로드캐스트 */
  async update(mutator, broadcastEvent = null, { systemSync = false } = {}) {
    const result = mutator(this.state);
    if (!systemSync) {
      const prevTime = Number(this.state.updatedAt) || 0;
      this.state.updatedAt = Math.max(Date.now(), prevTime + 1);
      this.state.userModified = hasRealClassData(this.state);
      this.state.hasUnsyncedLocalEdits = true;
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        this.state.editedWhileOffline = true;
      }
    }
    await this._writeDB(this.state);
    if (systemSync) {
      this.isSystemSyncing = true;
      try {
        this._emit();
      } finally {
        this.isSystemSyncing = false;
      }
    } else {
      this._emit();
    }
    if (this.channel) {
      this.channel.postMessage({
        tabId: TAB_ID,
        type: 'state-updated',
        event: broadcastEvent,
      });
    }
    return result;
  }

  /** 서버 업로드/복원 완료 후 리비전 및 동기화 상태 메타데이터만 조용히 기록 (재업로드 루프 방지) */
  async markCloudSynced(classId, rev, updatedAt = 0) {
    if (!this.state) return;
    if (classId) this.state.lastSyncedClassId = String(classId);
    if (Number.isFinite(Number(rev)) && Number(rev) > 0) {
      this.state.cloudRev = Math.max(Number(this.state.cloudRev || 0), Math.trunc(Number(rev)));
    }
    if (Number.isFinite(Number(updatedAt)) && Number(updatedAt) > 0) {
      this.state.updatedAt = Math.max(Number(this.state.updatedAt || 0), Number(updatedAt));
    }
    this.state.hasUnsyncedLocalEdits = false;
    this.state.editedWhileOffline = false;
    await this._writeDB(this.state);
  }

  /** 오프라인/네트워크 오류 상태에서 편집이 발생했음을 기록 (재연결 시 충돌·백업 안내용) */
  async markEditedWhileOffline() {
    if (!this.state) return;
    this.state.editedWhileOffline = true;
    this.state.hasUnsyncedLocalEdits = true;
    await this._writeDB(this.state);
  }

  _emit() {
    for (const fn of this.listeners) {
      try { fn(this.state); } catch (e) { console.error(e); }
    }
  }

  async _onBroadcast(msg) {
    if (!msg || msg.tabId === TAB_ID) return;
    await this._reloadFromStorage();
    if (msg.event) {
      for (const fn of this.syncListeners) {
        try { fn(msg.event); } catch (e) { console.error(e); }
      }
    }
  }

  async _reloadFromStorage() {
    const latest = await this._readDB();
    if (latest && latest.schemaVersion === 1) {
      this.state = this._ensureShape(latest);
      this._emit();
    }
  }

  /** JSON 백업 내보내기 */
  exportBackupJson() {
    return JSON.stringify({
      app: 'Class123-Restored',
      exportedAt: new Date().toISOString(),
      data: this.state,
    }, null, 2);
  }

  /** JSON 백업 복원 */
  async importBackupJson(jsonText) {
    let parsed;
    try {
      parsed = JSON.parse(jsonText);
    } catch {
      throw new Error('올바른 JSON 파일이 아닙니다.');
    }
    const payload = parsed.data && parsed.data.schemaVersion ? parsed.data : parsed;
    if (!payload || !Array.isArray(payload.students) || !payload.classInfo) {
      throw new Error('클래스123 복원 백업 형식과 맞지 않습니다.');
    }
    this.state = this._ensureShape({
      ...payload,
      userModified: true,
      hasUnsyncedLocalEdits: true,
      updatedAt: Math.max(Date.now(), (Number(this.state?.updatedAt) || 0) + 1),
    });
    await this._writeDB(this.state);
    this._emit();
    if (this.channel) {
      this.channel.postMessage({ tabId: TAB_ID, type: 'state-updated', event: { kind: 'restored' } });
    }
  }

  /** Firestore 원격 교사 스냅샷을 로컬 상태에 안전 반영 (구버전/샘플 역전 덮어쓰기 차단 + cloudConfig · submissions 보존) */
  async applyCloudSnapshot(remoteData, { force = false, remoteUpdatedAt = 0, classId = '' } = {}) {
    if (!remoteData || typeof remoteData !== 'object') return false;
    const localHasReal = hasRealClassData(this.state);
    const remoteHasReal = hasRealClassData(remoteData);
    const localRev = Math.max(0, Math.trunc(Number(this.state?.cloudRev || 0)));
    const remoteRev = Math.max(0, Math.trunc(Number(remoteData.cloudRev || 0)));
    const localTime = Number(this.state?.updatedAt || 0);
    const rTime = Math.max(Number(remoteData.updatedAt || 0), Number(remoteUpdatedAt || 0));

    if (!force) {
      // 1) 로컬은 교사가 수정한 실제 학급인데 원격이 초기 샘플이면 절대 덮어쓰지 않음
      if (localHasReal && !remoteHasReal) {
        return false;
      }
      // 2) 리비전 번호(cloudRev)가 양쪽에 모두 있으면 시계 차이와 무관하게 리비전 우선 비교
      if (remoteRev > 0 && localRev > 0 && remoteRev < localRev) {
        return false;
      }
      // 3) 구버전 스냅샷(cloudRev 미기록)은 타임스탬프 비교로 역전 방지
      if (remoteRev === 0 && localTime > 0 && rTime > 0 && rTime < localTime) {
        return false;
      }
    }

    const preservedCloud = this.state?.cloudConfig ? { ...this.state.cloudConfig } : null;
    const preservedSubs = this.state?.submissions ? { ...this.state.submissions } : {};
    const resolvedClassId = classId || preservedCloud?.classId || '';
    this.isApplyingCloud = true;
    try {
      this.state = this._ensureShape({
        ...remoteData,
        updatedAt: rTime || localTime,
        cloudRev: Math.max(remoteRev, 0),
        lastSyncedClassId: resolvedClassId,
        hasUnsyncedLocalEdits: false,
        editedWhileOffline: false,
        userModified: remoteHasReal,
        cloudConfig: preservedCloud || remoteData.cloudConfig,
        submissions: { ...(remoteData.submissions || {}), ...preservedSubs },
      });
      await this._writeDB(this.state);
      this._emit();
      if (this.channel) {
        this.channel.postMessage({ tabId: TAB_ID, type: 'state-updated', event: { kind: 'restored' } });
      }
      return true;
    } finally {
      this.isApplyingCloud = false;
    }
  }

  async resetToDemo() {
    const prevCloud = this.state?.cloudConfig ? { ...this.state.cloudConfig } : null;
    const prevRev = Math.max(0, Math.trunc(Number(this.state?.cloudRev || 0)));
    const fresh = createDefaultState();
    fresh.updatedAt = Date.now();
    fresh.cloudRev = prevRev;
    fresh.lastSyncedClassId = prevCloud?.classId || '';
    fresh.hasUnsyncedLocalEdits = true;
    fresh.userModified = false;
    if (prevCloud) fresh.cloudConfig = prevCloud;
    this.state = fresh;
    await this._writeDB(this.state);
    this._emit();
    if (this.channel) {
      this.channel.postMessage({ tabId: TAB_ID, type: 'state-updated', event: { kind: 'restored' } });
    }
  }
}

export const store = new AppStore();

/** 학생의 사이버지식정보방 접속 허용 여부 계산 (개별 > 모둠 > 학급 전체 우선순위) */
export function isStudentCyberAllowed(cyberRoom, student) {
  if (!cyberRoom || !student) return false;
  const stRule = cyberRoom.studentAccess?.[student.id];
  if (stRule === 'allow') return true;
  if (stRule === 'block') return false;
  const grpRule = student.groupId ? cyberRoom.groupAccess?.[student.groupId] : null;
  if (grpRule === 'allow') return true;
  if (grpRule === 'block') return false;
  return Boolean(cyberRoom.globalAllowed);
}

/** 학생 보유 사이버 코인 조회 */
export function getStudentCyberCoins(cyberRoom, studentId) {
  const n = Number(cyberRoom?.coins?.[studentId] ?? 0);
  return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0;
}
