// 학생용 무스크롤 단일 화면 대시보드 (클래스123 디자인 · 중복 요소 제거 · 캐릭터/내점수/모둠점수/학급점수 + 지금 할 일 + 교사 허용 항목만 표시 · Firestore 실시간 동기화)

import { store, getStillAvatarUrl, todayIso, isStudentCyberAllowed, getStudentCyberCoins } from './store.js';
import { playSound } from './audio.js';
import { gradeQuizSubmission } from './quiz-csv.js';
import { mountWorksheetEditor, renderWorksheetComposite } from './worksheet-renderer.js';
import {
  DEFAULT_FIREBASE_CONFIG,
  DEFAULT_CLASS_ID,
  parseStudentConnectHash,
  connectStudentCloud,
  uploadFileToDrive,
  resolveFirestoreAssetUrl,
} from './cloud-sync.js';

const SERVER_CACHE_KEY = 'cr2_student_server_v1';
const SESSION_KEY = 'cr2_student_session_v1';

let dataMode = 'local'; // 'cloud' | 'local'
let cloudClient = null;
let classData = {
  className: '우리 반',
  motto: '',
  starsPerEgg: 10,
  driveBridgeUrl: '',
  driveFolderName: '클래스레볼루션2',
  students: [],
  groups: [],
  growth: {
    eggs: 0,
    pendingTrailCount: 0,
    goals: [],
  },
  wbScoreboard: {
    baseGroupMode: 'sum',
    specialGroupScores: {},
  },
  assignments: [],
  selfChecks: [],
  cyberRoom: {
    globalAllowed: false,
    studentAccess: {},
    groupAccess: {},
    coins: {},
    sites: [],
    activeSessions: {},
  },
};
let allSubmissions = {};
let loggedStudentId = null;
let activeView = 'dashboard'; // 'dashboard' | 'done' | 'growth'
let activeAssignmentId = null;
let assignmentOriginView = 'dashboard';
let activeWorksheetCtrl = null;
let draftFiles = [];
let draftQuizAnswers = {};
let loginError = '';

// 사이버지식정보방 활성 세션 상태
let activeCyberSession = null;
let cyberTerminateMsg = '';

const appEl = document.getElementById('student-app');
const toastEl = document.getElementById('st-toast');
let toastTimer = null;

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function showStToast(msg) {
  if (!toastEl) return;
  toastEl.textContent = msg;
  toastEl.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toastEl.hidden = true; }, 2600);
}

function loadSavedServer() {
  try { return JSON.parse(localStorage.getItem(SERVER_CACHE_KEY) || 'null'); } catch { return null; }
}
function saveServer(info) {
  try { localStorage.setItem(SERVER_CACHE_KEY, JSON.stringify(info)); } catch {}
}
function loadSavedSession() {
  try { return localStorage.getItem(SESSION_KEY) || null; } catch { return null; }
}
function saveSession(studentId) {
  try {
    if (studentId) localStorage.setItem(SESSION_KEY, studentId);
    else localStorage.removeItem(SESSION_KEY);
  } catch {}
}

/** 학생 제출물 저장 (클라우드 모드면 Firestore, 로컬 모드면 IndexedDB) */
async function persistSubmission(assignmentId, studentId, submission) {
  if (dataMode === 'cloud' && cloudClient) {
    await cloudClient.saveSubmission(assignmentId, studentId, submission);
  } else {
    await store.update((s) => {
      if (!s.submissions) s.submissions = {};
      if (!s.submissions[assignmentId]) s.submissions[assignmentId] = {};
      s.submissions[assignmentId][studentId] = submission;
    });
    allSubmissions = store.getState().submissions || {};
  }
}

/** 학생 셀프 체크표(퀘스트) 저장 */
async function persistSelfCheck(checkId, studentId, value) {
  if (dataMode === 'cloud' && cloudClient) {
    const target = (classData.selfChecks || []).find((c) => c.id === checkId);
    if (target) {
      if (!target.entries) target.entries = {};
      target.entries[studentId] = value;
    }
    await cloudClient.saveSelfCheckEntry(checkId, studentId, value);
  } else {
    const today = todayIso();
    await store.update((s) => {
      const target = (s.selfChecks || []).find((c) => c.id === checkId);
      if (!target) return;
      if (!target.entries) target.entries = {};
      target.entries[studentId] = value;
      if (target.linkedChecklistItemId) {
        if (!s.checklist.entriesByDate[today]) s.checklist.entriesByDate[today] = {};
        s.checklist.entriesByDate[today][`${studentId}::${target.linkedChecklistItemId}`] =
          target.mode === 'count' ? (Number(value) > 0 ? String(value) : '') : Boolean(value);
      }
    });
  }
}

/** 사이버지식정보방 세션 및 코인 변동 저장 */
async function persistCyberState(studentId, { active, siteId = '', siteTitle = '', coinsAfter = null }) {
  if (classData.cyberRoom) {
    if (!classData.cyberRoom.coins) classData.cyberRoom.coins = {};
    if (typeof coinsAfter === 'number') classData.cyberRoom.coins[studentId] = Math.max(0, Math.floor(coinsAfter));
  }
  if (dataMode === 'cloud' && cloudClient) {
    await cloudClient.saveCyberSession(studentId, {
      active: Boolean(active),
      siteId,
      siteTitle,
      startedAt: activeCyberSession?.startedAt || Date.now(),
      coinsAfter: typeof coinsAfter === 'number' ? Math.max(0, Math.floor(coinsAfter)) : null,
    });
  } else {
    await store.update((s) => {
      if (!s.cyberRoom) return;
      if (typeof coinsAfter === 'number') {
        s.cyberRoom.coins[studentId] = Math.max(0, Math.floor(coinsAfter));
      }
      if (active) {
        s.cyberRoom.activeSessions[studentId] = {
          siteId,
          siteTitle,
          startedAt: activeCyberSession?.startedAt || Date.now(),
          lastPingAt: Date.now(),
        };
      } else {
        delete s.cyberRoom.activeSessions[studentId];
      }
    });
  }
}

/** 사이버지식정보방 즉시 접속 종료 */
async function terminateCyberSession(reasonMessage = '', silent = false) {
  const prev = activeCyberSession;
  if (!prev) return;
  if (prev.timerId) clearInterval(prev.timerId);
  if (prev.worker) {
    try { prev.worker.terminate(); } catch {}
  }
  activeCyberSession = null;

  if (prev.popupWin && !prev.popupWin.closed) {
    try { prev.popupWin.close(); } catch {}
  }

  const frame = document.getElementById('st-cyber-frame');
  if (frame) {
    try { frame.src = 'about:blank'; } catch {}
  }

  const me = getCurrentStudent();
  if (me) {
    await persistCyberState(me.id, { active: false, coinsAfter: prev.coins }).catch(() => {});
  }

  if (reasonMessage) {
    cyberTerminateMsg = reasonMessage;
    if (!silent) playSound('timerAlarm');
  } else if (!silent) {
    playSound('cardFlip');
  }
  render();
}

function formatMmSs(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const mm = String(Math.floor(s / 60)).padStart(2, '0');
  const ss = String(s % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

function getCurrentStudent() {
  return (classData.students || []).find((s) => s.id === loggedStudentId) || null;
}

/** 모둠별 합산/평균 + 교사 특별 모둠점수 계산 */
function computeGroupSummaries() {
  const groups = [...(classData.groups || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const students = (classData.students || []).filter((s) => !s.trashed);
  const baseMode = classData.wbScoreboard?.baseGroupMode === 'avg' ? 'avg' : 'sum';
  const specialMap = classData.wbScoreboard?.specialGroupScores || {};

  return groups.map((g) => {
    const members = students.filter((s) => s.groupId === g.id);
    const sum = members.reduce((acc, m) => acc + (Number(m.score) || 0), 0);
    const baseScore = baseMode === 'avg'
      ? (members.length > 0 ? Math.floor(sum / members.length) : 0)
      : sum;
    const special = Number(specialMap[g.id] || 0);
    return {
      group: g,
      memberCount: members.length,
      baseScore,
      special,
      total: baseScore + special,
    };
  });
}

/** 학생 개인 기준 화면 모델 생성 */
function buildStudentDashboardModel(me) {
  const assignments = [...(classData.assignments || [])]
    .filter((a) => (Array.isArray(a.targetStudentIds) ? a.targetStudentIds.includes(me.id) : true))
    .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));

  // 지금 할 과제: 미마감 미제출 과제 + 다시제출 요청 과제 + 실시간 진행 중 퀴즈
  const todoList = assignments.filter((a) => {
    const sub = allSubmissions[a.id]?.[me.id];
    if (sub?.status === 'redo') return true;
    if (a.closed) return false;
    return !sub;
  });

  // 실시간 진행 중 퀴즈를 최우선 정렬
  todoList.sort((a, b) => {
    const aLive = a.kind === 'quiz' && a.quizMode === 'live' && a.liveQuiz?.active ? 1 : 0;
    const bLive = b.kind === 'quiz' && b.quizMode === 'live' && b.liveQuiz?.active ? 1 : 0;
    return bLive - aLive;
  });

  const doneList = assignments.filter((a) => {
    const sub = allSubmissions[a.id]?.[me.id];
    return Boolean(sub) && sub.status !== 'redo';
  });
  const feedbackCount = doneList.filter((a) => Boolean(allSubmissions[a.id]?.[me.id]?.feedback)).length;

  // 교사가 '우리 반 공유(shared)'로 허용한 과제만 노출
  const galleryList = assignments.filter((a) => a.visibility === 'shared');

  // 교사가 태블릿 전송을 허용한 내 퀘스트만 노출
  const myQuests = [...(classData.selfChecks || [])]
    .filter((sc) => sc.sendToTablet !== false)
    .filter((sc) => !Array.isArray(sc.targetStudentIds) || sc.targetStudentIds.length === 0 || sc.targetStudentIds.includes(me.id))
    .sort((a, b) => {
      const doneA = a.mode === 'count' ? Number(a.entries?.[me.id] || 0) >= Math.max(1, Number(a.targetCount) || 1) : Boolean(a.entries?.[me.id]);
      const doneB = b.mode === 'count' ? Number(b.entries?.[me.id] || 0) >= Math.max(1, Number(b.targetCount) || 1) : Boolean(b.entries?.[me.id]);
      return Number(doneA) - Number(doneB);
    });

  const cr = classData.cyberRoom || {};
  const cyberAllowed = isStudentCyberAllowed(cr, me);
  const cyberSites = (cr.sites || []).filter((s) => s.enabled !== false);
  const showCyberSection = cyberAllowed && cyberSites.length > 0;
  const myCoins = getStudentCyberCoins(cr, me.id);

  const groupSummaries = computeGroupSummaries();
  const myGroupSummary = groupSummaries.find((gs) => gs.group.id === me.groupId) || null;

  const eggs = Number(classData.growth?.eggs) || 0;
  const starsPerEgg = Math.max(5, Number(classData.starsPerEgg) || 10);
  const filledStars = Math.min(starsPerEgg, Math.max(0, Number(classData.growth?.pendingTrailCount) || 0));
  const goals = [...(classData.growth?.goals || [])].sort((a, b) => (Number(a.targetEggs) || 0) - (Number(b.targetEggs) || 0));
  const nextGoal = goals.find((g) => (Number(g.targetEggs) || 0) > eggs) || null;

  return {
    assignments,
    todoList,
    doneList,
    feedbackCount,
    galleryList,
    myQuests,
    cyberAllowed,
    cyberSites,
    showCyberSection,
    myCoins,
    groupSummaries,
    myGroupSummary,
    eggs,
    starsPerEgg,
    filledStars,
    goals,
    nextGoal,
  };
}

function openAssignment(me, asgId, originView = activeView) {
  activeAssignmentId = asgId;
  assignmentOriginView = originView || 'dashboard';
  const existingSub = allSubmissions[activeAssignmentId]?.[me.id];
  draftFiles = Array.isArray(existingSub?.files) ? structuredClone(existingSub.files) : [];
  draftQuizAnswers = existingSub?.quizAnswers ? structuredClone(existingSub.quizAnswers) : {};
  render();
}

function bindFirestoreAssetLinks(container) {
  container.querySelectorAll('[data-fs-open]').forEach((aEl) => {
    const raw = aEl.dataset.fsOpen || '';
    if (raw.startsWith('fsasset://')) {
      aEl.onclick = async (ev) => {
        ev.preventDefault();
        try {
          const url = await resolveFirestoreAssetUrl(raw);
          window.open(url, '_blank', 'noopener');
        } catch (err) {
          showStToast(`파일 열기 실패: ${err.message}`);
        }
      };
    }
  });
  container.querySelectorAll('[data-fs-dl]').forEach((aEl) => {
    const raw = aEl.dataset.fsDl || '';
    if (raw.startsWith('fsasset://')) {
      aEl.onclick = async (ev) => {
        ev.preventDefault();
        try {
          const url = await resolveFirestoreAssetUrl(raw);
          const tmp = document.createElement('a');
          tmp.href = url;
          tmp.download = aEl.dataset.fsName || 'attachment';
          tmp.click();
        } catch (err) {
          showStToast(`다운로드 실패: ${err.message}`);
        }
      };
    }
  });
}

function render() {
  const me = getCurrentStudent();
  if (!me) {
    if (activeCyberSession) terminateCyberSession('', true);
    renderLogin();
    return;
  }

  if (activeCyberSession) {
    const cr = classData.cyberRoom || {};
    const stillAllowed = isStudentCyberAllowed(cr, me);
    const liveSite = (cr.sites || []).find((x) => x.id === activeCyberSession.site.id && x.enabled !== false);
    if (!stillAllowed || !liveSite) {
      terminateCyberSession('선생님이 사이버지식정보방 접속을 종료했습니다.');
      return;
    }
    const latestCoins = getStudentCyberCoins(cr, me.id);
    if (latestCoins > activeCyberSession.coins) {
      activeCyberSession.coins = latestCoins;
      const coinEl = document.getElementById('st-cyber-coin-live');
      if (coinEl) coinEl.textContent = `🪙 ${activeCyberSession.coins}코인`;
    }
    return;
  }

  if (activeAssignmentId) {
    const asg = (classData.assignments || []).find((a) => a.id === activeAssignmentId);
    if (asg) {
      renderAssignmentWork(me, asg);
      return;
    }
    activeAssignmentId = null;
  }

  if (activeView === 'done' || activeView === 'growth') {
    renderSubOverlayView(me);
  } else {
    renderDashboard(me);
  }
}

/** 1. 클래스123 스타일 로그인 화면 */
function renderLogin() {
  appEl.innerHTML = `
    <div class="st-login-screen">
      <form class="st-login-wrap" id="st-login-form">
        <div class="st-login-topbar">
          <span>🌱 ${esc(classData.className || '클래스123')} · 학생 로그인</span>
          <span class="st-login-mode-tag">${dataMode === 'cloud' ? '☁️ 실시간 연결' : '💻 로컬 모드'}</span>
        </div>
        <div class="st-login-body">
          <h1>반가워요! 내 화면으로 입장하세요</h1>
          <p class="st-login-sub">선생님이 알려주신 아이디와 비밀번호를 입력해 주세요.</p>
          ${loginError ? `<p class="st-error" role="alert">${esc(loginError)}</p>` : ''}
          <label class="st-field">
            <span>아이디</span>
            <input type="text" name="loginId" autocomplete="username" autocapitalize="none" placeholder="예: s01" required autofocus>
          </label>
          <label class="st-field">
            <span>비밀번호</span>
            <div class="st-pw-wrap">
              <input type="password" name="loginPw" id="st-login-pw" autocomplete="current-password" placeholder="비밀번호 입력" required>
              <button type="button" class="st-pw-toggle" id="st-toggle-pw">보기</button>
            </div>
          </label>
          <button type="submit" class="st-btn is-primary" style="margin-top:6px;width:100%;">입장하기</button>
        </div>
      </form>
    </div>
  `;

  const pwInput = appEl.querySelector('#st-login-pw');
  const pwToggle = appEl.querySelector('#st-toggle-pw');
  if (pwInput && pwToggle) {
    pwToggle.onclick = () => {
      const nextShow = pwInput.type === 'password';
      pwInput.type = nextShow ? 'text' : 'password';
      pwToggle.textContent = nextShow ? '숨김' : '보기';
    };
  }

  appEl.querySelector('#st-login-form').onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const idIn = String(fd.get('loginId') || '').trim().toLowerCase();
    const pwIn = String(fd.get('loginPw') || '').trim();
    const found = (classData.students || []).find(
      (s) => !s.trashed && String(s.loginId || '').trim().toLowerCase() === idIn
    );
    if (!found) {
      loginError = '등록되지 않은 아이디입니다. 선생님께 확인해 주세요.';
      renderLogin();
      return;
    }
    if (found.loginEnabled === false) {
      loginError = '현재 접속이 제한된 계정입니다. 선생님께 문의해 주세요.';
      renderLogin();
      return;
    }
    if (String(found.loginPw ?? '') !== pwIn) {
      loginError = '비밀번호가 일치하지 않습니다.';
      renderLogin();
      return;
    }
    loginError = '';
    loggedStudentId = found.id;
    activeView = 'dashboard';
    activeAssignmentId = null;
    saveSession(found.id);
    playSound('restoreDone');
    render();
  };
}

/** 상단 단일 클래스123 프로필 · 3대 점수 바 (캐릭터 · 내점수 · 모둠점수 · 학급점수 단 1회 표시, 중복 없음) */
function renderTopBar(me, m, showHomeBtn = false) {
  const myGroupName = m.myGroupSummary?.group?.name || '';
  const myGroupScore = m.myGroupSummary ? m.myGroupSummary.total : null;
  const starPct = Math.min(100, Math.round((m.filledStars / m.starsPerEgg) * 100));

  return `
    <header class="st-c123-topbar">
      <div class="st-c123-identity">
        ${showHomeBtn ? `
          <button type="button" class="st-home-btn" id="st-btn-go-home" title="홈 화면으로">
            ← 홈
          </button>
        ` : ''}
        <div class="st-c123-avatar-ring">
          <img src="${getStillAvatarUrl(me.avatarId)}" alt="${esc(me.name)}">
        </div>
        <div class="st-c123-who">
          <div class="st-c123-name-line">
            <span class="st-c123-num">${me.number}번</span>
            <strong>${esc(me.name)}</strong>
            ${myGroupName ? `<span class="st-group-chip">${esc(myGroupName)}</span>` : ''}
          </div>
          <span class="st-c123-class-txt">${esc(classData.className || '우리 반')}</span>
        </div>
      </div>

      <div class="st-c123-metrics" aria-label="내 점수 · 모둠점수 · 학급점수">
        <div class="st-metric-box is-my">
          <span class="st-metric-lbl">내 점수</span>
          <strong class="st-metric-val ${(me.score ?? 0) < 0 ? 'is-neg' : ''}">${me.score ?? 0}<small>점</small></strong>
        </div>

        <button type="button" class="st-metric-box is-grp" data-goto-sub="growth" title="모둠 및 학급 목표 현황 보기">
          <span class="st-metric-lbl">${myGroupName ? `${esc(myGroupName)} 점수` : '모둠점수'}</span>
          <strong class="st-metric-val">${myGroupScore !== null ? `${myGroupScore}<small>점</small>` : '<small>-</small>'}</strong>
        </button>

        <button type="button" class="st-metric-box is-class" data-goto-sub="growth" title="우리 반 황금알 목표 보기">
          <div class="st-metric-class-row">
            <span class="st-metric-lbl">학급점수</span>
            <span class="st-metric-trail">${m.filledStars}/${m.starsPerEgg}</span>
          </div>
          <strong class="st-metric-val">🥚 ${m.eggs}<small>알</small></strong>
          <div class="st-metric-bar"><i style="width:${starPct}%;"></i></div>
        </button>
      </div>

      <div class="st-c123-actions">
        ${m.doneList.length > 0 ? `
          <button type="button" class="st-btn is-outline is-sm st-done-btn" data-goto-sub="done">
            📬 제출함 ${m.doneList.length}${m.feedbackCount > 0 ? `<span class="st-fb-dot">피드백 ${m.feedbackCount}</span>` : ''}
          </button>
        ` : ''}
        <button type="button" class="st-btn is-outline is-sm" id="st-btn-logout">로그아웃</button>
      </div>
    </header>
  `;
}

function bindTopBarEvents() {
  const logoutBtn = appEl.querySelector('#st-btn-logout');
  if (logoutBtn) {
    logoutBtn.onclick = () => {
      loggedStudentId = null;
      activeAssignmentId = null;
      activeView = 'dashboard';
      saveSession(null);
      render();
    };
  }
  const homeBtn = appEl.querySelector('#st-btn-go-home');
  if (homeBtn) {
    homeBtn.onclick = () => {
      activeAssignmentId = null;
      activeWorksheetCtrl = null;
      activeView = 'dashboard';
      render();
    };
  }
  appEl.querySelectorAll('[data-goto-sub]').forEach((btn) => {
    btn.onclick = () => {
      const target = btn.dataset.gotoSub;
      activeAssignmentId = null;
      activeView = activeView === target ? 'dashboard' : target;
      render();
    };
  });
}

/** 2. 무스크롤 학생 메인 화면: [지금 할 일] + [교사가 허용한 활동(있을 때만 표시)] */
function renderDashboard(me) {
  const m = buildStudentDashboardModel(me);
  const hasAllowedExtras = m.showCyberSection || m.galleryList.length > 0;
  const pendingQuestList = m.myQuests;
  const totalTodoCount = m.todoList.length + pendingQuestList.filter((sc) => {
    if (sc.mode === 'count') return Number(sc.entries?.[me.id] || 0) < Math.max(1, Number(sc.targetCount) || 1);
    return !Boolean(sc.entries?.[me.id]);
  }).length;

  appEl.innerHTML = `
    <div class="st-viewport-shell">
      ${renderTopBar(me, m, false)}

      ${cyberTerminateMsg ? `
        <div class="st-cyber-alert-inline" role="alert">
          <span>⛔ <strong>사이버지식정보방 종료:</strong> ${esc(cyberTerminateMsg)}</span>
          <button type="button" class="st-btn is-outline is-sm" id="btn-dismiss-cy-alert">확인</button>
        </div>
      ` : ''}

      <main class="st-c123-stage ${hasAllowedExtras ? 'has-side' : 'is-single'}">
        <!-- 좌측(또는 전체): 지금 할 일 (과제 + 내 퀘스트 통합, 바깥 스크롤 없음) -->
        <section class="st-panel st-todo-panel" aria-label="지금 할 일">
          <div class="st-panel-head">
            <div class="st-panel-title">
              <h2>📋 지금 할 일</h2>
              <span class="st-count-pill ${totalTodoCount > 0 ? 'is-alert' : 'is-ok'}">
                ${totalTodoCount > 0 ? `${totalTodoCount}개 남음` : '모두 완료'}
              </span>
            </div>
            ${m.nextGoal ? `
              <span class="st-goal-hint">🎯 학급 목표 ${m.nextGoal.targetEggs}알: ${esc(m.nextGoal.reward)}</span>
            ` : ''}
          </div>

          <div class="st-panel-body">
            ${(m.todoList.length === 0 && pendingQuestList.length === 0) ? `
              <div class="st-empty-center">
                <img src="${getStillAvatarUrl(me.avatarId)}" alt="" class="st-empty-avatar">
                <strong>지금 해야 할 과제나 퀘스트가 없어요!</strong>
                <span>선생님이 새 활동을 열면 이 화면에 바로 나타납니다.</span>
              </div>
            ` : `
              <div class="st-todo-compact-grid">
                ${m.todoList.map((a) => {
                  const sub = allSubmissions[a.id]?.[me.id];
                  const isLive = a.kind === 'quiz' && a.quizMode === 'live' && a.liveQuiz?.active;
                  const isRedo = sub?.status === 'redo';
                  const kindBadge = isLive
                    ? '🔴 실시간 퀴즈'
                    : a.kind === 'worksheet'
                      ? '📝 워크시트'
                      : a.kind === 'quiz'
                        ? '⚡ 퀴즈'
                        : '📎 과제';
                  return `
                    <button type="button" class="st-task-item ${isLive ? 'is-live' : ''} ${isRedo ? 'is-redo' : ''}" data-open-work="${a.id}">
                      <div class="st-task-top">
                        <span class="st-task-kind">${kindBadge}${a.subject ? ` · ${esc(a.subject)}` : ''}</span>
                        <span class="st-task-state">${isRedo ? '다시 제출' : (a.dueDate ? `~${esc(a.dueDate)}` : '시작하기 ›')}</span>
                      </div>
                      <strong class="st-task-title">${esc(a.title)}</strong>
                      ${a.description ? `<span class="st-task-desc">${esc(a.description)}</span>` : ''}
                    </button>
                  `;
                }).join('')}

                ${pendingQuestList.map((sc) => {
                  const isCount = sc.mode === 'count';
                  const targetCnt = Math.max(1, Number(sc.targetCount) || 1);
                  const raw = sc.entries?.[me.id];
                  const cnt = Number(raw || 0);
                  const done = isCount ? cnt >= targetCnt : Boolean(raw);
                  return `
                    <div class="st-quest-item ${done ? 'is-done' : ''}">
                      <div class="st-quest-info">
                        <span class="st-task-kind">🎯 셀프 체크</span>
                        <strong class="st-task-title">${esc(sc.title)}</strong>
                      </div>
                      <div class="st-quest-ctrl">
                        ${isCount ? `
                          ${cnt > 0 ? `<button type="button" class="st-q-step" data-q-dec="${sc.id}">-</button>` : ''}
                          <button type="button" class="st-q-main-btn ${done ? 'is-done' : ''}" data-q-inc="${sc.id}">
                            ${done ? `✓ ${cnt}/${targetCnt}` : `+1 (${cnt}/${targetCnt})`}
                          </button>
                        ` : `
                          <button type="button" class="st-q-main-btn ${done ? 'is-done' : ''}" data-q-toggle="${sc.id}">
                            ${done ? '✓ 완료됨' : '완료 체크'}
                          </button>
                        `}
                      </div>
                    </div>
                  `;
                }).join('')}
              </div>
            `}
          </div>
        </section>

        <!-- 우측: 선생님이 허용한 항목만 표시 (허용된 게 없으면 아예 렌더링하지 않음) -->
        ${hasAllowedExtras ? `
          <aside class="st-side-column" aria-label="선생님이 허용한 활동">
            ${m.showCyberSection ? `
              <section class="st-panel st-allowed-panel">
                <div class="st-panel-head">
                  <div class="st-panel-title">
                    <h2>💻 사이버지식정보방</h2>
                    <span class="st-pill is-coin">🪙 ${m.myCoins}코인</span>
                  </div>
                </div>
                <div class="st-panel-body">
                  <div class="st-allowed-list">
                    ${m.cyberSites.map((site) => {
                      const entryCost = Math.max(0, Number(site.entryCost) || 0);
                      const perMin = Math.max(0, Number(site.coinPerMin) ?? 1);
                      const canEnter = m.myCoins >= entryCost && (perMin === 0 || m.myCoins > entryCost);
                      const costTxt = entryCost === 0 && perMin === 0
                        ? '무료'
                        : `${entryCost > 0 ? `입장 ${entryCost} · ` : ''}${perMin > 0 ? `분당 ${perMin}코인` : ''}`;
                      return `
                        <div class="st-site-row">
                          <div class="st-site-meta">
                            <strong>${esc(site.title)}</strong>
                            <span>${esc(site.category || '학습')} · ${costTxt}</span>
                          </div>
                          <button type="button" class="st-btn ${canEnter ? 'is-primary' : 'is-outline'} is-sm" data-enter-cyber="${site.id}" ${canEnter ? '' : 'disabled'}>
                            ${canEnter ? '입장' : '코인부족'}
                          </button>
                        </div>
                      `;
                    }).join('')}
                  </div>
                </div>
              </section>
            ` : ''}

            ${m.galleryList.length > 0 ? `
              <section class="st-panel st-allowed-panel">
                <div class="st-panel-head">
                  <div class="st-panel-title">
                    <h2>🖼️ 친구 작품 공유</h2>
                    <span class="st-count-pill">${m.galleryList.length}개</span>
                  </div>
                </div>
                <div class="st-panel-body">
                  <div class="st-allowed-list">
                    ${m.galleryList.map((gAsg) => `
                      <button type="button" class="st-site-row is-clickable" data-open-gallery="${gAsg.id}">
                        <div class="st-site-meta">
                          <strong>${esc(gAsg.title)}</strong>
                          <span>우리 반 친구 작품 보기</span>
                        </div>
                        <span class="st-go-arrow">›</span>
                      </button>
                    `).join('')}
                  </div>
                </div>
              </section>
            ` : ''}
          </aside>
        ` : ''}
      </main>
    </div>
  `;

  bindTopBarEvents();

  const dismissBtn = appEl.querySelector('#btn-dismiss-cy-alert');
  if (dismissBtn) {
    dismissBtn.onclick = () => {
      playSound('confirm');
      cyberTerminateMsg = '';
      renderDashboard(me);
    };
  }

  appEl.querySelectorAll('[data-open-work]').forEach((btn) => {
    btn.onclick = () => openAssignment(me, btn.dataset.openWork, 'dashboard');
  });

  appEl.querySelectorAll('[data-open-gallery]').forEach((btn) => {
    btn.onclick = () => openAssignment(me, btn.dataset.openGallery, 'gallery');
  });

  appEl.querySelectorAll('[data-enter-cyber]').forEach((btn) => {
    btn.onclick = () => {
      const site = m.cyberSites.find((x) => x.id === btn.dataset.enterCyber);
      if (site) startCyberSession(me, site);
    };
  });

  bindQuestActions(me, m.myQuests);
}

function bindQuestActions(me, myQuests) {
  appEl.querySelectorAll('[data-q-toggle]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const sc = myQuests.find((x) => x.id === b.dataset.qToggle);
      if (!sc) return;
      const next = !Boolean(sc.entries?.[me.id]);
      await persistSelfCheck(sc.id, me.id, next);
      playSound(next ? 'pickResult' : 'cardFlip');
      render();
    };
  });

  appEl.querySelectorAll('[data-q-inc]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const sc = myQuests.find((x) => x.id === b.dataset.qInc);
      if (!sc) return;
      const targetCnt = Math.max(1, Number(sc.targetCount) || 1);
      const cur = Number(sc.entries?.[me.id] || 0);
      const next = cur >= targetCnt ? targetCnt : cur + 1;
      await persistSelfCheck(sc.id, me.id, next);
      playSound(next >= targetCnt ? 'fanfare' : 'tick');
      render();
    };
  });

  appEl.querySelectorAll('[data-q-dec]').forEach((b) => {
    b.onclick = async (e) => {
      e.stopPropagation();
      const sc = myQuests.find((x) => x.id === b.dataset.qDec);
      if (!sc) return;
      const cur = Number(sc.entries?.[me.id] || 0);
      const next = Math.max(0, cur - 1);
      await persistSelfCheck(sc.id, me.id, next);
      playSound('cardFlip');
      render();
    };
  });
}

/** 3. 보조 상세 화면: 제출함·피드백 확인(done) / 모둠·학급 목표 현황(growth) */
function renderSubOverlayView(me) {
  const m = buildStudentDashboardModel(me);

  appEl.innerHTML = `
    <div class="st-viewport-shell">
      ${renderTopBar(me, m, true)}
      <main class="st-c123-stage is-single">
        ${activeView === 'done' ? `
          <section class="st-panel">
            <div class="st-panel-head">
              <div class="st-panel-title">
                <h2>📬 내가 제출한 과제 · 선생님 피드백</h2>
                <span class="st-count-pill">${m.doneList.length}건</span>
              </div>
            </div>
            <div class="st-panel-body">
              <div class="st-todo-compact-grid">
                ${m.doneList.map((a) => {
                  const sub = allSubmissions[a.id]?.[me.id];
                  const isGraded = sub?.status === 'graded';
                  return `
                    <button type="button" class="st-task-item" data-open-done="${a.id}">
                      <div class="st-task-top">
                        <span class="st-task-kind">${a.kind === 'worksheet' ? '📝 워크시트' : a.kind === 'quiz' ? '⚡ 퀴즈' : '📎 과제'}</span>
                        <span class="st-badge ${isGraded ? 'is-graded' : 'is-sub'}">${isGraded ? '채점완료' : '제출완료'}</span>
                      </div>
                      <strong class="st-task-title">${esc(a.title)}</strong>
                      ${sub?.feedback ? `<span class="st-fb-inline">💬 ${esc(sub.feedback)}</span>` : ''}
                    </button>
                  `;
                }).join('')}
              </div>
            </div>
          </section>
        ` : `
          <section class="st-panel">
            <div class="st-panel-head">
              <div class="st-panel-title">
                <h2>🥚 우리 반 목표 & 🏆 모둠 점수</h2>
              </div>
            </div>
            <div class="st-panel-body">
              <div class="st-growth-grid">
                <div>
                  <h3 style="margin:0 0 10px;font-size:15px;">🎯 황금알 보상 목표</h3>
                  ${m.goals.length === 0 ? `<p style="color:#857c6d;font-size:13.5px;">등록된 학급 목표가 없습니다.</p>` : `
                    <div style="display:flex;flex-direction:column;gap:8px;">
                      ${m.goals.map((g) => {
                        const achieved = m.eggs >= (Number(g.targetEggs) || 0);
                        return `
                          <div class="st-goal-item ${achieved ? 'is-achieved' : ''}">
                            <strong>${achieved ? '🎉' : '🎯'} ${g.targetEggs}알 · ${esc(g.reward)}</strong>
                            <span class="st-badge ${achieved ? 'is-graded' : 'is-todo'}">${achieved ? '달성!' : `${Math.max(0, Number(g.targetEggs) - m.eggs)}알 남음`}</span>
                          </div>
                        `;
                      }).join('')}
                    </div>
                  `}
                </div>
                <div>
                  <h3 style="margin:0 0 10px;font-size:15px;">🏆 우리 반 모둠 점수</h3>
                  ${m.groupSummaries.length === 0 ? `<p style="color:#857c6d;font-size:13.5px;">구성된 모둠이 없습니다.</p>` : `
                    <div class="st-group-rank-list">
                      ${m.groupSummaries.map((gs) => {
                        const isMine = gs.group.id === me.groupId;
                        return `
                          <div class="st-group-score-card ${isMine ? 'is-mine' : ''}">
                            <div style="display:flex;align-items:center;justify-content:space-between;">
                              <strong>${esc(gs.group.name)}</strong>
                              ${isMine ? `<span class="st-badge is-todo">내 모둠</span>` : ''}
                            </div>
                            <div class="st-group-score-val">${gs.total}점</div>
                          </div>
                        `;
                      }).join('')}
                    </div>
                  `}
                </div>
              </div>
            </div>
          </section>
        `}
      </main>
    </div>
  `;

  bindTopBarEvents();
  appEl.querySelectorAll('[data-open-done]').forEach((btn) => {
    btn.onclick = () => openAssignment(me, btn.dataset.openDone, 'done');
  });
}

/** 사이버지식정보방 입장 및 실행 */
async function startCyberSession(me, site) {
  const cr = classData.cyberRoom || {};
  if (!isStudentCyberAllowed(cr, me)) {
    showStToast('현재 사이버지식정보방 접속이 제한되어 있습니다.');
    return;
  }
  const entryCost = Math.max(0, Number(site.entryCost) || 0);
  const coinPerMin = Math.max(0, Number(site.coinPerMin) ?? 1);
  const timeLimitSec = Math.max(0, Number(site.timeLimitMin) || 0) * 60;
  const openMode = site.openMode === 'popup' ? 'popup' : 'iframe';
  let coins = getStudentCyberCoins(cr, me.id);

  if (coins < entryCost || (coinPerMin > 0 && coins <= entryCost)) {
    showStToast('보유 코인이 부족하여 입장할 수 없습니다.');
    return;
  }

  let popupWin = null;
  if (openMode === 'popup') {
    const w = window.screen.availWidth || window.innerWidth || 1280;
    const h = window.screen.availHeight || window.innerHeight || 800;
    popupWin = window.open(
      site.url,
      'cr2_cyber_popup',
      `width=${w},height=${h},left=0,top=0,menubar=no,toolbar=no,location=no,status=no,resizable=yes,scrollbars=yes`
    );
    if (!popupWin) {
      showStToast('팝업이 차단되었습니다! 팝업을 허용한 뒤 다시 눌러주세요.');
      return;
    }
    try { popupWin.focus(); } catch {}
  }

  cyberTerminateMsg = '';
  coins = Math.max(0, coins - entryCost);

  activeCyberSession = {
    site: { ...site, openMode, entryCost, coinPerMin, timeLimitSec },
    popupWin,
    startedAt: Date.now(),
    elapsedSec: 0,
    chargedMinutes: 0,
    loadCount: 0,
    coins,
    timerId: null,
    worker: null,
    ticking: false,
  };

  playSound('restoreDone');
  await persistCyberState(me.id, {
    active: true,
    siteId: site.id,
    siteTitle: site.title,
    coinsAfter: coins,
  }).catch(() => {});

  if (openMode === 'popup') renderCyberPopupController(me);
  else renderCyberViewer(me);

  const onTick = async () => {
    if (!activeCyberSession || activeCyberSession.ticking) return;
    activeCyberSession.ticking = true;
    try {
      if (activeCyberSession.site.openMode === 'popup' && activeCyberSession.popupWin && activeCyberSession.popupWin.closed) {
        await terminateCyberSession('', false);
        return;
      }

      const elapsed = Math.max(0, Math.floor((Date.now() - activeCyberSession.startedAt) / 1000));
      activeCyberSession.elapsedSec = elapsed;
      const sInfo = activeCyberSession.site;

      const timeEl = document.getElementById('st-cyber-time-live');
      if (timeEl) {
        timeEl.textContent = sInfo.timeLimitSec > 0
          ? `⏱ 남은 시간 ${formatMmSs(Math.max(0, sInfo.timeLimitSec - elapsed))}`
          : `⏱ 이용 중 ${formatMmSs(elapsed)}`;
      }

      if (sInfo.timeLimitSec > 0 && elapsed >= sInfo.timeLimitSec) {
        await terminateCyberSession('지정된 이용 시간이 모두 종료되었습니다.');
        return;
      }

      const passedMinutes = Math.floor(elapsed / 60);
      if (sInfo.coinPerMin > 0 && passedMinutes > activeCyberSession.chargedMinutes) {
        const deltaMin = passedMinutes - activeCyberSession.chargedMinutes;
        activeCyberSession.chargedMinutes = passedMinutes;
        const nextCoins = Math.max(0, activeCyberSession.coins - sInfo.coinPerMin * deltaMin);
        activeCyberSession.coins = nextCoins;
        const coinEl = document.getElementById('st-cyber-coin-live');
        if (coinEl) coinEl.textContent = `🪙 ${nextCoins}코인`;

        await persistCyberState(me.id, {
          active: nextCoins > 0,
          siteId: sInfo.id,
          siteTitle: sInfo.title,
          coinsAfter: nextCoins,
        }).catch(() => {});

        if (nextCoins <= 0) {
          await terminateCyberSession('보유 코인이 모두 차감되어 접속을 종료합니다.');
          return;
        }
      }
    } finally {
      if (activeCyberSession) activeCyberSession.ticking = false;
    }
  };

  try {
    const blob = new Blob(['setInterval(() => postMessage(1), 1000);'], { type: 'application/javascript' });
    const workerUrl = URL.createObjectURL(blob);
    const worker = new Worker(workerUrl);
    URL.revokeObjectURL(workerUrl);
    worker.onmessage = () => { onTick(); };
    activeCyberSession.worker = worker;
  } catch {
    activeCyberSession.timerId = setInterval(() => { onTick(); }, 1000);
  }
}

function renderCyberPopupController(me) {
  if (!activeCyberSession) return;
  const { site, coins } = activeCyberSession;
  const m = buildStudentDashboardModel(me);

  appEl.innerHTML = `
    <div class="st-viewport-shell">
      ${renderTopBar(me, m, false)}
      <main class="st-c123-stage is-single">
        <section class="st-panel" style="align-items:center;justify-content:center;text-align:center;padding:32px;">
          <img src="assets/visuals/icon-cyber.svg" alt="" width="64" height="64">
          <h2 style="margin:10px 0 6px;">🪟 ${esc(site.title)} 이용 중</h2>
          <div style="display:flex;gap:10px;justify-content:center;margin:10px 0;">
            <span class="st-pill is-coin" id="st-cyber-coin-live">🪙 ${coins}코인</span>
            <span class="st-cyber-timer-pill" id="st-cyber-time-live">${site.timeLimitSec > 0 ? `⏱ 남은 시간 ${formatMmSs(site.timeLimitSec)}` : '⏱ 이용 중 00:00'}</span>
          </div>
          <div style="display:flex;gap:10px;justify-content:center;margin-top:8px;">
            <button type="button" class="st-btn is-primary" id="btn-focus-cyber-popup">팝업 창 열기</button>
            <button type="button" class="st-btn is-outline" id="btn-exit-cyber">이용 종료</button>
          </div>
        </section>
      </main>
    </div>
  `;

  bindTopBarEvents();
  document.getElementById('btn-focus-cyber-popup').onclick = () => {
    if (activeCyberSession?.popupWin && !activeCyberSession.popupWin.closed) activeCyberSession.popupWin.focus();
    else terminateCyberSession('', false);
  };
  document.getElementById('btn-exit-cyber').onclick = () => terminateCyberSession('', false);
}

function renderCyberViewer() {
  if (!activeCyberSession) return;
  const { site, coins } = activeCyberSession;

  appEl.innerHTML = `
    <div class="st-cyber-viewer">
      <header class="st-cyber-vbar">
        <div class="st-cyber-vleft">
          <img src="assets/visuals/icon-cyber.svg" alt="" width="22" height="22">
          <strong>${esc(site.title)}</strong>
        </div>
        <div class="st-cyber-vright">
          <span class="st-pill is-coin" id="st-cyber-coin-live">🪙 ${coins}코인</span>
          <span class="st-cyber-timer-pill" id="st-cyber-time-live">${site.timeLimitSec > 0 ? `⏱ 남은 시간 ${formatMmSs(site.timeLimitSec)}` : '⏱ 이용 중 00:00'}</span>
          <button type="button" class="st-btn is-outline is-sm" id="btn-exit-cyber">🚪 나가기</button>
        </div>
      </header>
      <div class="st-cyber-frame-wrap">
        <iframe
          id="st-cyber-frame"
          class="st-cyber-frame"
          sandbox="allow-scripts allow-same-origin allow-forms"
          referrerpolicy="no-referrer"
          title="${esc(site.title)}"
        ></iframe>
      </div>
    </div>
  `;

  const frame = document.getElementById('st-cyber-frame');
  frame.onload = () => {
    if (!activeCyberSession) return;
    activeCyberSession.loadCount += 1;
    if (activeCyberSession.site.strictSinglePage && activeCyberSession.loadCount >= 2) {
      terminateCyberSession('지정된 사이트 주소를 벗어나 접속을 종료합니다.');
    }
  };
  frame.src = site.url;
  document.getElementById('btn-exit-cyber').onclick = () => terminateCyberSession('', false);
}

/** 4. 과제 수행 · 채점 확인 · 친구 작품 열람 화면 */
function renderAssignmentWork(me, asg) {
  const m = buildStudentDashboardModel(me);
  const existingSub = allSubmissions[asg.id]?.[me.id] || null;
  const isGalleryView = assignmentOriginView === 'gallery' && asg.visibility === 'shared';
  const locked = Boolean(asg.closed) || (existingSub?.status === 'graded');
  const canAttachPhoto = asg.kind === 'general' || Boolean(asg.allowedTools?.photo);

  const grades = existingSub?.questionGrades ? Object.entries(existingSub.questionGrades) : [];
  const totalScore = grades.reduce((sum, [, g]) => sum + (Number(g.score) || 0), 0);
  const maxScore = grades.reduce((sum, [, g]) => sum + (Number(g.maxScore) || 0), 0);

  appEl.innerHTML = `
    <div class="st-viewport-shell">
      ${renderTopBar(me, m, true)}
      <main class="st-c123-stage is-single">
        <section class="st-panel">
          <div class="st-panel-head">
            <div class="st-panel-title">
              <button type="button" class="st-btn is-outline is-sm" id="st-btn-back">← 돌아가기</button>
              <h2>${esc(asg.title)}</h2>
              <span class="st-badge ${!existingSub ? 'is-todo' : existingSub.status === 'redo' ? 'is-redo' : existingSub.status === 'graded' ? 'is-graded' : 'is-sub'}">
                ${isGalleryView ? '친구 작품 공유' : !existingSub ? '미제출' : existingSub.status === 'redo' ? '다시제출 요청' : existingSub.status === 'graded' ? '채점완료' : '제출완료'}
              </span>
            </div>
            ${!isGalleryView && !locked ? `
              <button type="button" class="st-btn is-primary is-sm" id="st-btn-submit">
                ${existingSub ? '수정 제출하기' : '제출하기'}
              </button>
            ` : ''}
          </div>

          <div class="st-panel-body" style="display:flex;flex-direction:column;gap:14px;">
            ${asg.description ? `<p style="margin:0;font-size:14px;line-height:1.5;color:#4f4638;">${esc(asg.description).replace(/\n/g, '<br>')}</p>` : ''}

            ${existingSub && (existingSub.feedback || grades.length > 0) ? `
              <div class="st-teacher-fb">
                ${grades.length > 0 ? `<div><strong>채점 점수: ${totalScore} / ${maxScore}점</strong></div>` : ''}
                ${existingSub.feedback ? `<div>💬 선생님 피드백: ${esc(existingSub.feedback)}</div>` : ''}
                ${grades.filter(([, g]) => g.feedback).map(([qid, g]) => `
                  <div style="font-size:13px;margin-top:4px;">· 문항(${esc(qid)}): ${esc(g.feedback)} (${g.score}/${g.maxScore}점)</div>
                `).join('')}
              </div>
            ` : ''}

            ${isGalleryView ? renderSharedGalleryHtml(asg) : ''}

            ${!isGalleryView && asg.kind === 'worksheet' ? `<div id="st-ws-host"></div>` : ''}
            ${!isGalleryView && asg.kind === 'quiz' ? renderQuizWorkHtml(asg, existingSub, locked) : ''}

            ${!isGalleryView && asg.kind === 'general' ? `
              <label class="st-field">
                <span>과제 작성 내용</span>
                <textarea id="st-general-text" rows="5" ${locked ? 'readonly' : ''} placeholder="여기에 과제 내용을 작성하세요.">${esc(existingSub?.text || '')}</textarea>
              </label>
              <label class="st-field">
                <span>링크 제출 (선택)</span>
                <input type="url" id="st-general-link" value="${esc(existingSub?.link || '')}" ${locked ? 'readonly' : ''} placeholder="https://...">
              </label>
            ` : ''}

            ${!isGalleryView && canAttachPhoto ? `
              <div>
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
                  <strong style="font-size:13.5px;">📷 사진 · 파일 첨부 (${draftFiles.length}개)</strong>
                  ${!locked ? `
                    <label class="st-btn is-outline is-sm" style="cursor:pointer;">
                      + 사진/파일 올리기
                      <input type="file" id="st-file-upload" accept="image/*,.pdf,.doc,.docx,.hwp,.ppt,.pptx" hidden>
                    </label>
                  ` : ''}
                </div>
                ${draftFiles.length > 0 ? `
                  <div class="st-files-grid">
                    ${draftFiles.map((f, idx) => `
                      <div class="st-file-card">
                        ${f.mimeType?.startsWith('image/') && (f.thumbnailUrl || !String(f.viewUrl).startsWith('fsasset://'))
                          ? `<img src="${esc(f.thumbnailUrl || f.viewUrl)}" alt="${esc(f.name)}">`
                          : `<div style="height:86px;display:grid;place-items:center;font-size:28px;">📄</div>`}
                        <span title="${esc(f.name)}">${esc(f.name)}</span>
                        <div class="st-file-links">
                          <a href="${esc(f.viewUrl)}" data-fs-open="${esc(f.viewUrl)}" target="_blank" rel="noopener noreferrer">열람</a>
                          <a href="${esc(f.downloadUrl || f.viewUrl)}" data-fs-dl="${esc(f.downloadUrl || f.viewUrl)}" data-fs-name="${esc(f.name)}" download="${esc(f.name)}" target="_blank" rel="noopener noreferrer">다운로드</a>
                          ${!locked ? `<button type="button" data-rm-file="${idx}" style="margin-left:auto;color:#c92646;font-weight:800;">삭제</button>` : ''}
                        </div>
                      </div>
                    `).join('')}
                  </div>
                ` : ''}
              </div>
            ` : ''}
          </div>
        </section>
      </main>
    </div>
  `;

  bindTopBarEvents();
  bindFirestoreAssetLinks(appEl);

  appEl.querySelector('#st-btn-back').onclick = () => {
    activeAssignmentId = null;
    activeWorksheetCtrl = null;
    activeView = assignmentOriginView === 'done' ? 'done' : 'dashboard';
    render();
  };

  if (isGalleryView) {
    appEl.querySelectorAll('[data-gal-canvas]').forEach((cvs) => {
      const sid = cvs.dataset.galCanvas;
      const sub = allSubmissions[asg.id]?.[sid];
      if (sub) renderWorksheetComposite(cvs, asg.template, sub.worksheetData);
    });
    return;
  }

  if (asg.kind === 'worksheet') {
    const wsHost = appEl.querySelector('#st-ws-host');
    if (wsHost) {
      activeWorksheetCtrl = mountWorksheetEditor(wsHost, {
        template: asg.template,
        allowedTools: asg.allowedTools,
        initialAnswer: existingSub?.worksheetData || null,
        readOnly: locked,
      });
    }
  }

  if (asg.kind === 'quiz' && !locked) {
    appEl.querySelectorAll('[data-q-choice]').forEach((btn) => {
      btn.onclick = () => {
        draftQuizAnswers[btn.dataset.qid] = btn.dataset.qChoice;
        renderAssignmentWork(me, asg);
      };
    });
    appEl.querySelectorAll('[data-q-short]').forEach((inp) => {
      inp.oninput = () => { draftQuizAnswers[inp.dataset.qShort] = inp.value; };
    });
  }

  const fileInp = appEl.querySelector('#st-file-upload');
  if (fileInp) {
    fileInp.onchange = async () => {
      const file = fileInp.files?.[0];
      fileInp.value = '';
      if (!file) return;
      try {
        showStToast('서버에 파일을 업로드하는 중...');
        const uploaded = await uploadFileToDrive({
          bridgeUrl: classData.driveBridgeUrl || '',
          folderName: classData.driveFolderName || '클래스레볼루션2',
          assignmentTitle: asg.title,
          studentLabel: `${me.number}_${me.name}`,
          file,
        });
        draftFiles.push(uploaded);
        showStToast('파일이 업로드되었습니다!');
        renderAssignmentWork(me, asg);
      } catch (err) {
        showStToast(`업로드 실패: ${err.message}`);
      }
    };
  }

  appEl.querySelectorAll('[data-rm-file]').forEach((b) => {
    b.onclick = () => {
      draftFiles.splice(Number(b.dataset.rmFile), 1);
      renderAssignmentWork(me, asg);
    };
  });

  const submitBtn = appEl.querySelector('#st-btn-submit');
  if (submitBtn) {
    submitBtn.onclick = async () => {
      submitBtn.disabled = true;
      try {
        const payload = {
          assignmentId: asg.id,
          studentId: me.id,
          status: 'submitted',
          submittedAt: Date.now(),
          files: draftFiles,
          feedback: existingSub?.feedback || '',
          rewardGiven: Boolean(existingSub?.rewardGiven),
          questionGrades: existingSub?.questionGrades || {},
        };

        if (asg.kind === 'worksheet' && activeWorksheetCtrl) {
          payload.worksheetData = activeWorksheetCtrl.getAnswer();
        } else if (asg.kind === 'general') {
          payload.text = appEl.querySelector('#st-general-text')?.value.trim() || '';
          payload.link = appEl.querySelector('#st-general-link')?.value.trim() || '';
        } else if (asg.kind === 'quiz') {
          const questions = asg.quiz?.questions || [];
          const graded = gradeQuizSubmission(questions, draftQuizAnswers);
          payload.quizAnswers = { ...draftQuizAnswers };
          payload.questionGrades = graded.questionGrades;
          payload.status = asg.quizMode === 'live' && asg.liveQuiz?.active ? 'submitted' : 'graded';
        }

        await persistSubmission(asg.id, me.id, payload);
        playSound('slotDone');
        showStToast('제출 완료!');
        if (!(asg.kind === 'quiz' && asg.quizMode === 'live' && asg.liveQuiz?.active)) {
          activeAssignmentId = null;
          activeWorksheetCtrl = null;
          activeView = 'dashboard';
        }
        render();
      } catch (err) {
        showStToast(`제출 실패: ${err.message}`);
        submitBtn.disabled = false;
      }
    };
  }
}

function renderQuizWorkHtml(asg, existingSub, locked) {
  const allQuestions = asg.quiz?.questions || [];
  const isLiveActive = asg.quizMode === 'live' && asg.liveQuiz?.active;
  const visibleQuestions = isLiveActive
    ? [allQuestions[asg.liveQuiz.currentIndex]].filter(Boolean)
    : allQuestions;
  const showExplain = isLiveActive
    ? Boolean(asg.liveQuiz?.revealAnswer)
    : Boolean(existingSub && asg.quiz?.showExplainImmediately);

  return `
    <div class="st-quiz-list">
      ${isLiveActive ? `<div class="st-badge is-redo" style="align-self:flex-start;">🔴 실시간 퀴즈 진행 중 (${asg.liveQuiz.currentIndex + 1} / ${allQuestions.length}번)</div>` : ''}
      ${visibleQuestions.map((q) => {
        const curAns = String(draftQuizAnswers[q.id] ?? '');
        return `
          <div class="st-quiz-q">
            <h4>${q.number}. ${esc(q.prompt)} <small style="color:#7d7465;">(${q.points}점)</small></h4>
            ${q.type === 'choice' || q.type === 'ox' ? `
              <div class="st-quiz-choices">
                ${(q.choices || []).map((ch, idx) => {
                  const val = q.type === 'ox' ? ch : String(idx + 1);
                  const picked = curAns.toUpperCase() === val.toUpperCase();
                  return `
                    <button type="button" class="st-choice-btn ${picked ? 'is-picked' : ''}" data-qid="${q.id}" data-q-choice="${esc(val)}" ${locked ? 'disabled' : ''}>
                      ${q.type === 'ox' ? ch : `${idx + 1}. ${esc(ch)}`}
                    </button>
                  `;
                }).join('')}
              </div>
            ` : `
              <input type="text" data-q-short="${q.id}" value="${esc(curAns)}" ${locked ? 'readonly' : ''} placeholder="정답을 입력하세요" style="min-height:46px;padding:0 14px;border:2px solid #d9d3c3;border-radius:10px;font-size:15px;">
            `}
            ${showExplain ? `
              <div class="st-quiz-explain">
                <strong>정답: ${esc(q.answer)}</strong>
                ${q.explanation ? `<div>${esc(q.explanation)}</div>` : ''}
              </div>
            ` : ''}
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function renderSharedGalleryHtml(asg) {
  const subMap = allSubmissions[asg.id] || {};
  const entries = (classData.students || [])
    .filter((s) => Boolean(subMap[s.id]))
    .map((s) => ({ student: s, sub: subMap[s.id] }));

  if (entries.length === 0) {
    return `<p style="color:#7d7465;">아직 공유된 친구 작품이 없습니다.</p>`;
  }

  return `
    <div class="st-todo-compact-grid">
      ${entries.map(({ student, sub }) => `
        <div class="st-file-card" style="padding:12px;">
          <strong>${student.number}번 ${esc(student.name)}</strong>
          ${asg.kind === 'worksheet' ? `<canvas data-gal-canvas="${student.id}" style="width:100%;height:auto;border-radius:8px;"></canvas>` : ''}
          ${sub.text ? `<p style="margin:0;font-size:13.5px;">${esc(sub.text)}</p>` : ''}
          ${(sub.files || []).filter((f) => f.mimeType?.startsWith('image/')).map((f) => `<img src="${esc(f.thumbnailUrl || f.viewUrl)}" alt="">`).join('')}
        </div>
      `).join('')}
    </div>
  `;
}

async function bootstrapStudentApp() {
  const hashServer = parseStudentConnectHash(location.hash);
  if (hashServer) {
    saveServer(hashServer);
    history.replaceState(null, '', location.pathname + location.search);
  }
  const serverInfo = hashServer || loadSavedServer() || {
    config: DEFAULT_FIREBASE_CONFIG,
    classId: DEFAULT_CLASS_ID,
  };
  loggedStudentId = loadSavedSession();

  if (serverInfo?.config && serverInfo?.classId) {
    try {
      dataMode = 'cloud';
      cloudClient = await connectStudentCloud(serverInfo.config, serverInfo.classId, {
        onClassUpdate: (data) => {
          classData = {
            className: data.className || '우리 반',
            motto: data.motto || '',
            starsPerEgg: Math.max(5, Number(data.starsPerEgg) || 10),
            driveBridgeUrl: data.driveBridgeUrl || '',
            driveFolderName: data.driveFolderName || '클래스레볼루션2',
            students: Array.isArray(data.students) ? data.students : [],
            groups: Array.isArray(data.groups) ? data.groups : [],
            growth: data.growth || { eggs: 0, pendingTrailCount: 0, goals: [] },
            wbScoreboard: data.wbScoreboard || { baseGroupMode: 'sum', specialGroupScores: {} },
            assignments: Array.isArray(data.assignments) ? data.assignments : [],
            selfChecks: Array.isArray(data.selfChecks) ? data.selfChecks : [],
            cyberRoom: data.cyberRoom || classData.cyberRoom,
          };
          render();
        },
        onSubmissionsUpdate: (grouped) => {
          allSubmissions = grouped || {};
          render();
        },
      });
      return;
    } catch (err) {
      console.warn('[Student Cloud] fallback to local:', err);
    }
  }

  dataMode = 'local';
  await store.init();
  const syncLocal = () => {
    const st = store.getState();
    classData = {
      className: st.classInfo?.name || '우리 반',
      motto: st.classInfo?.motto || '',
      starsPerEgg: Math.max(5, Number(st.classInfo?.starsPerEgg) || 10),
      driveBridgeUrl: st.cloudConfig?.driveBridgeUrl || '',
      driveFolderName: st.cloudConfig?.driveFolderName || '클래스레볼루션2',
      students: (st.students || []).filter((s) => !s.trashed),
      groups: st.groups || [],
      growth: {
        eggs: Number(st.growth?.eggs) || 0,
        pendingTrailCount: Array.isArray(st.growth?.pendingTrail) ? st.growth.pendingTrail.length : 0,
        goals: Array.isArray(st.growth?.goals) ? st.growth.goals : [],
      },
      wbScoreboard: st.wbScoreboard || { baseGroupMode: 'sum', specialGroupScores: {} },
      assignments: st.assignments || [],
      selfChecks: st.selfChecks || [],
      cyberRoom: st.cyberRoom || classData.cyberRoom,
    };
    allSubmissions = st.submissions || {};
    render();
  };
  store.subscribe(syncLocal);
  syncLocal();
}

bootstrapStudentApp();
