// 외부 만능칠판(class_score/만능칠판7) 연결 및 황금알·모둠점수 양방향 실시간 동기화 브리지
import { store, uid } from './store.js';
import { showToast, presentOutcome } from './effects.js';

const WB_TEST_REL_URL = '../만능칠판7/index.html';
const WB_WINDOW_NAME = 'class_score_whiteboard_7';
const WB_PENDING_KEY = 'cr2_wb_pending_images_v1';
const WB_BRIDGE_CHANNEL = 'cr2-wb-bridge-v1';

export const CR2_WB7_SCORE_SYNC_KEY = 'cr2_wb7_score_sync_v1';
export const CR2_WB7_SCORE_SYNC_CHANNEL = 'cr2-wb7-score-sync-v1';
const CR2_WB7_FX_KEY = 'cr2_wb7_fx_v1';
const CR2_WB7_FX_CHANNEL = 'cr2-wb7-fx-v1';

const BRIDGE_SENDER_ID = `cr2-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;

let wbWindowRef = null;
let scoreSyncChannel = null;
let fxSyncChannel = null;
let bridgeSeq = 0;
let applyingFromWb7 = false;
let lastKnownSig = '';
let lastHandledRev = '';
let bridgeInitialized = false;

/** 점수·모둠 동기화 비교용 정규 시그니처 (소속 학생 아바타 포함) */
function buildBridgeSignature(count, teams) {
  return JSON.stringify({
    count: Math.trunc(Number(count) || 0),
    teams: (teams || []).map((t) => ({
      id: String(t.id || ''),
      name: String(t.name || ''),
      score: Math.trunc(Number(t.score) || 0),
      members: Array.isArray(t.members)
        ? t.members.map((m) => `${m.id}:${m.name}:${m.avatarId}`).join(',')
        : '',
    })),
  });
}

/** 클래스레볼루션2 상태로부터 모둠별 기본 점수(합산/평균) 계산 */
function calcGroupBaseScore(state, groupId) {
  const activeStudents = (state.students || []).filter((s) => !s.trashed && s.groupId === groupId);
  const sum = activeStudents.reduce((acc, st) => acc + (Math.trunc(Number(st.score)) || 0), 0);
  const baseMode = state.wbScoreboard?.baseGroupMode === 'avg' ? 'avg' : 'sum';
  if (baseMode === 'avg') {
    return activeStudents.length > 0 ? Math.floor(sum / activeStudents.length) : 0;
  }
  return sum;
}

/** 클래스레볼루션2 현재 황금알(학급점수) + 모둠점수 + 모둠원 캐릭터 스냅샷 추출 */
export function computeCr2BridgeSnapshot(state) {
  const groups = [...(state?.groups || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const activeStudents = (state?.students || []).filter((s) => !s.trashed).sort((a, b) => a.number - b.number);
  const specialMap = state?.wbScoreboard?.specialGroupScores || {};
  const teams = groups.map((g) => {
    const baseScore = calcGroupBaseScore(state, g.id);
    const special = Math.trunc(Number(specialMap[g.id] || 0));
    const members = activeStudents
      .filter((s) => s.groupId === g.id)
      .map((s) => ({ id: s.id, name: s.name, avatarId: s.avatarId }));
    return {
      id: String(g.id),
      name: String(g.name || '모둠'),
      score: baseScore + special,
      members,
    };
  });
  return {
    count: Math.trunc(Number(state?.growth?.eggs) || 0),
    teams,
  };
}

/** 클래스레볼루션2 → 만능칠판7로 최신 황금알·모둠점수 발행 */
function publishCr2ScoreSnapshot(state, { force = false } = {}) {
  if (applyingFromWb7 || !state) return;
  const { count, teams } = computeCr2BridgeSnapshot(state);
  const sig = buildBridgeSignature(count, teams);
  if (!force && sig === lastKnownSig) return;

  lastKnownSig = sig;
  const rev = `${BRIDGE_SENDER_ID}:${++bridgeSeq}`;
  lastHandledRev = rev;

  const packet = {
    rev,
    source: 'cr2',
    updatedAt: Date.now(),
    count,
    teams,
  };

  try {
    localStorage.setItem(CR2_WB7_SCORE_SYNC_KEY, JSON.stringify(packet));
  } catch {}
  try {
    scoreSyncChannel?.postMessage(packet);
  } catch {}
}

/** 만능칠판7 → 클래스레볼루션2로 전달된 점수·모둠 패킷 원자적 반영 */
async function applyWb7ScorePacket(packet) {
  if (!packet || typeof packet !== 'object' || packet.source !== 'wb7' || !Array.isArray(packet.teams)) {
    return;
  }
  if (packet.rev && packet.rev === lastHandledRev) {
    return;
  }

  const curState = store.getState();
  if (!curState) return;
  if (packet.rev && curState.wbScoreboard?.lastAppliedWbRev === packet.rev) {
    lastHandledRev = packet.rev;
    return;
  }

  const nextCount = Math.max(-10000, Math.min(10000, Math.trunc(Number(packet.count) || 0)));
  const incomingTeams = packet.teams.slice(0, 24).map((t, idx) => ({
    id: String(t?.id || `grp-${idx + 1}`),
    name: String(t?.name || `그룹 ${idx + 1}`).trim() || `그룹 ${idx + 1}`,
    score: Math.max(-10000, Math.min(10000, Math.trunc(Number(t?.score) || 0))),
  }));

  const curSnap = computeCr2BridgeSnapshot(curState);
  const curSig = buildBridgeSignature(curSnap.count, curSnap.teams);
  const incomingSig = buildBridgeSignature(nextCount, incomingTeams);

  lastHandledRev = packet.rev || '';
  if (incomingSig === curSig) {
    lastKnownSig = incomingSig;
    return;
  }

  applyingFromWb7 = true;
  let achievedOutcome = null;

  try {
    await store.update((s) => {
      if (!s.wbScoreboard) s.wbScoreboard = { baseGroupMode: 'sum', specialGroupScores: {} };
      if (!s.wbScoreboard.specialGroupScores || typeof s.wbScoreboard.specialGroupScores !== 'object') {
        s.wbScoreboard.specialGroupScores = {};
      }

      // 1. 모둠 목록 매칭 (ID 우선 매칭 -> 미매칭 시 동일 이름 매칭 -> 신규 생성)
      const existingGroups = Array.isArray(s.groups) ? s.groups : [];
      const usedExistingIds = new Set();
      const nextGroups = [];
      const resolvedScores = new Map();

      incomingTeams.forEach((team, idx) => {
        let matched = existingGroups.find((g) => g.id === team.id && !usedExistingIds.has(g.id));
        if (!matched) {
          matched = existingGroups.find((g) => g.name === team.name && !usedExistingIds.has(g.id));
        }
        if (matched) {
          usedExistingIds.add(matched.id);
          matched.name = team.name;
          matched.order = idx;
          nextGroups.push(matched);
          resolvedScores.set(matched.id, team.score);
        } else {
          const newGrp = {
            id: team.id || uid('grp'),
            name: team.name,
            order: idx,
          };
          nextGroups.push(newGrp);
          resolvedScores.set(newGrp.id, team.score);
        }
      });

      // 삭제된 모둠 처리 (소속 학생들의 groupId 해제)
      const keptGroupIds = new Set(nextGroups.map((g) => g.id));
      for (const st of s.students || []) {
        if (st.groupId && !keptGroupIds.has(st.groupId)) {
          st.groupId = null;
        }
      }
      s.groups = nextGroups;

      // 2. 모둠별 총점 = 모둠원 기본점수 + 특별 모둠점수가 되도록 보너스 점수 역산 반영
      const nextSpecialScores = {};
      for (const grp of nextGroups) {
        const targetTotal = resolvedScores.get(grp.id) ?? 0;
        const baseScore = calcGroupBaseScore(s, grp.id);
        nextSpecialScores[grp.id] = targetTotal - baseScore;
      }
      s.wbScoreboard.specialGroupScores = nextSpecialScores;

      // 3. 학급 황금알(count) 동기화 반영
      const prevEggs = Math.trunc(Number(s.growth.eggs) || 0);
      const eggDelta = nextCount - prevEggs;
      if (eggDelta !== 0) {
        s.growth.eggs = nextCount;
        s.growth.specialEggs = Math.trunc(Number(s.growth.specialEggs) || 0) + eggDelta;

        const achievedGoals = nextCount > prevEggs
          ? (s.growth.goals || [])
              .filter((g) => Number(g.targetEggs) > prevEggs && Number(g.targetEggs) <= nextCount)
              .sort((a, b) => a.targetEggs - b.targetEggs)
          : [];

        const histEntry = {
          id: uid('hist'),
          timestamp: Date.now(),
          kind: 'egg',
          delta: eggDelta,
          reason: '만능칠판7 점수판 연동',
          studentIds: [],
          studentNames: ['학급 전체'],
          reverted: false,
        };
        s.history.unshift(histEntry);
        if (s.history.length > 500) s.history.length = 500;

        if (achievedGoals.length > 0) {
          achievedOutcome = {
            kind: 'egg',
            delta: eggDelta,
            reason: histEntry.reason,
            eggsNow: nextCount,
            achievedGoals,
            historyId: histEntry.id,
          };
        }
      }

      if (packet.rev) {
        s.wbScoreboard.lastAppliedWbRev = packet.rev;
      }
    });

    const syncedSnap = computeCr2BridgeSnapshot(store.getState());
    lastKnownSig = buildBridgeSignature(syncedSnap.count, syncedSnap.teams);

    // ID 매칭 과정에서 기존 그룹 ID가 유지되어 만능칠판7 쪽 팀 ID와 다를 경우 정규화된 스냅샷 재공유
    const incomingIds = incomingTeams.map((t) => t.id).join('|');
    const syncedIds = syncedSnap.teams.map((t) => t.id).join('|');
    if (incomingIds !== syncedIds) {
      applyingFromWb7 = false;
      publishCr2ScoreSnapshot(store.getState(), { force: true });
    }
  } finally {
    applyingFromWb7 = false;
  }

  if (achievedOutcome) {
    presentOutcome(achievedOutcome);
  }
}

/** 클래스레볼루션2 부팅 시 황금알·모둠점수 양방향 브리지 초기화 */
export async function initWhiteboardScoreBridge() {
  if (bridgeInitialized) return;
  bridgeInitialized = true;

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      scoreSyncChannel = new BroadcastChannel(CR2_WB7_SCORE_SYNC_CHANNEL);
      scoreSyncChannel.onmessage = (ev) => {
        if (ev.data?.source === 'wb7') {
          applyWb7ScorePacket(ev.data).catch(() => {});
        }
      };
    } catch {}
    try {
      fxSyncChannel = new BroadcastChannel(CR2_WB7_FX_CHANNEL);
    } catch {}
  }

  // 클래스레볼루션2에서 점수·황금알·목표 달성 연출 발생 시 열려 있는 만능칠판7로 실시간 전달
  window.addEventListener('class123:fx-dispatched', (ev) => {
    const items = ev.detail?.items;
    if (!Array.isArray(items) || items.length === 0) return;
    const packet = {
      id: uid('wbfx'),
      timestamp: Date.now(),
      items,
      mutedOnSameDevice: Boolean(ev.detail?.mutedOnSameDevice),
    };
    try {
      localStorage.setItem(CR2_WB7_FX_KEY, JSON.stringify(packet));
    } catch {}
    try {
      fxSyncChannel?.postMessage(packet);
    } catch {}
  });

  window.addEventListener('storage', (ev) => {
    if (ev.key === CR2_WB7_SCORE_SYNC_KEY && ev.newValue) {
      try {
        const packet = JSON.parse(ev.newValue);
        if (packet?.source === 'wb7') {
          applyWb7ScorePacket(packet).catch(() => {});
        }
      } catch {}
    }
  });

  // 클래스레볼루션2가 닫혀 있던 동안 만능칠판7에서 변경된 점수가 있으면 먼저 흡수
  let pendingWbPacket = null;
  try {
    const raw = localStorage.getItem(CR2_WB7_SCORE_SYNC_KEY);
    if (raw) pendingWbPacket = JSON.parse(raw);
  } catch {}

  const state = store.getState();
  const wbIsNewer = !state?.userModified || (Number(pendingWbPacket?.updatedAt || 0) > Number(state?.updatedAt || 0));
  if (
    pendingWbPacket &&
    pendingWbPacket.source === 'wb7' &&
    pendingWbPacket.rev &&
    pendingWbPacket.rev !== state?.wbScoreboard?.lastAppliedWbRev &&
    wbIsNewer
  ) {
    await applyWb7ScorePacket(pendingWbPacket);
  } else {
    publishCr2ScoreSnapshot(state, { force: true });
  }

  store.subscribe(() => {
    publishCr2ScoreSnapshot(store.getState());
  });
}

/** 복사된 외부 만능칠판(만능칠판7) 열기 또는 포커스 */
export function openExternalWhiteboard(hashSuffix = '') {
  // 만능칠판7을 열기 직전 현재 황금알·모둠점수 스냅샷을 최신 상태로 보장
  const curState = store.getState();
  if (curState) publishCr2ScoreSnapshot(curState, { force: true });

  const targetUrl = new URL(WB_TEST_REL_URL, location.href);
  if (hashSuffix) {
    targetUrl.hash = hashSuffix.replace(/^#/, '');
  }
  try {
    if (wbWindowRef && !wbWindowRef.closed) {
      if (hashSuffix) wbWindowRef.location.hash = hashSuffix.replace(/^#/, '');
      wbWindowRef.focus();
      return wbWindowRef;
    }
    const opened = window.open(targetUrl.href, WB_WINDOW_NAME);
    if (opened) {
      wbWindowRef = opened;
      opened.focus();
      return opened;
    }
  } catch {
    // 무시 후 현재 창 이동 폴백 안내
  }
  location.href = targetUrl.href;
  return null;
}

/** 과제 모듈에서 개별/다중/전체 학생 과제 이미지를 외부 만능칠판(만능칠판7)으로 즉시 전송 */
export function sendImagesToWhiteboard(items) {
  if (!Array.isArray(items) || items.length === 0) return;
  try {
    localStorage.setItem(WB_PENDING_KEY, JSON.stringify(items));
  } catch {
    showToast({ title: '칠판 전송 용량을 초과했습니다. 학생 수를 줄여 다시 시도해 주세요.', tone: 'minus' });
    return;
  }

  const alreadyOpen = Boolean(wbWindowRef && !wbWindowRef.closed);
  openExternalWhiteboard(`cr2-import=${Date.now()}`);

  if (alreadyOpen && typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(WB_BRIDGE_CHANNEL);
      ch.postMessage({ type: 'import-images', count: items.length });
      setTimeout(() => ch.close(), 400);
    } catch {}
  }

  showToast({ title: `만능칠판으로 자료 ${items.length}개를 전송했습니다.`, tone: 'plus' });
}
