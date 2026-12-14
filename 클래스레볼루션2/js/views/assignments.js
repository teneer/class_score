// 교사용 과제 관리 모듈 (워크시트 배경지·도구제한 · 배경지/답변 분리 실시간 합성 · 문항별 영역 크롭 일괄 채점 · 외부 AI CSV 퀴즈/실시간 퀴즈 · 서버/구글드라이브 연결 설정)

import { store, uid, todayIso, hasRealClassData } from '../store.js';
import { playSound } from '../audio.js';
import { applyStudentScoreBatch } from '../score-engine.js';
import { presentOutcome, showToast, escapeHtml, escapeAttr } from '../effects.js';
import {
  AI_QUIZ_PROMPT,
  downloadQuizTemplateCsv,
  parseQuizCsv,
} from '../quiz-csv.js';
import {
  BUILTIN_BACKGROUNDS,
  DEFAULT_ALLOWED_TOOLS,
  getTemplatePages,
  renderWorksheetComposite,
  renderCroppedRegion,
} from '../worksheet-renderer.js';
import { importTemplateFiles } from '../doc-importer.js';
import { sendImagesToWhiteboard } from '../whiteboard-bridge.js';
import {
  DEFAULT_FIREBASE_CONFIG,
  DEFAULT_CLASS_ID,
  GOOGLE_APPS_SCRIPT_TEMPLATE,
  parseFirebaseConfig,
  buildStudentConnectUrl,
  testDriveBridge,
  uploadFileToDrive,
  resolveFirestoreAssetUrl,
  compressImageToDataUrl,
  isCloudConnected,
  isCloudReadyForPush,
  setCloudHandshakeDone,
  connectTeacherCloud,
  disconnectCloud,
  syncTeacherStateToCloud,
  pullTeacherStateFromCloud,
  pushSubmissionToCloud,
} from '../cloud-sync.js';

let activeAssignmentId = null;
let detailTab = 'overview'; // 'overview' | 'byQuestion' | 'liveQuiz'
let filterStatus = 'all'; // 'all' | 'open' | 'closed'
let filterType = 'all'; // 'all' | 'worksheet' | 'general' | 'quiz'
let selectedStudentId = null;
let activeQuestionId = null;
let selectedGradeStudentIds = new Set();
let anonymousGrading = false;
let onlyUngraded = false;
let editingRegions = false;
let regionPageIndex = 0;
let regionRefStudentId = '';
let viewerPageIndex = 0;
let wbSendSelectedIds = new Set();

/** 학생 객체에서 과제 배당 보존용 최소 프로필 스냅샷 추출 */
function toAssignedRosterEntry(st, fallbackIdx = 0) {
  return {
    id: st.id,
    number: Number(st.number) || (fallbackIdx + 1),
    name: String(st.name || '학생'),
    gender: st.gender === 'M' ? 'M' : 'F',
    avatarId: Number(st.avatarId) || 1,
    groupId: st.groupId || null,
  };
}

/**
 * 과제 대상 학생 목록 반환
 * - 출제 시점에 고정된 targetStudentIds 기준으로 반환하여 이후 학급 명단이 바뀌어도 변경 전 학생에게만 유지
 * - 명단에서 휴지통으로 갔거나 영구 삭제/전체 교체된 학생도 교사가 과제에서 수동 삭제하기 전까지는 assignedRoster 스냅샷으로 배당 유지
 */
function getTargetStudentsForAssignment(state, asg) {
  const allStudents = Array.isArray(state?.students) ? state.students : [];
  if (Array.isArray(asg?.targetStudentIds)) {
    const byId = new Map(allStudents.map((s) => [s.id, s]));
    const snapById = new Map(
      (Array.isArray(asg.assignedRoster) ? asg.assignedRoster : []).map((r) => [r.id, r])
    );
    const resolved = asg.targetStudentIds.map((sid, idx) => {
      const live = byId.get(sid);
      if (live) {
        return {
          ...live,
          _rosterStatus: live.trashed ? 'trashed' : 'active',
        };
      }
      const snap = snapById.get(sid) || {
        id: sid,
        number: idx + 1,
        name: '삭제된 학생',
        gender: 'F',
        avatarId: 1,
        groupId: null,
      };
      return {
        ...snap,
        score: 0,
        positive: 0,
        negative: 0,
        absent: false,
        trashed: true,
        _rosterStatus: 'deleted',
      };
    });
    return resolved.sort((a, b) => (Number(a.number) || 9999) - (Number(b.number) || 9999));
  }
  return allStudents
    .filter((s) => !s.trashed)
    .sort((a, b) => a.number - b.number)
    .map((s) => ({ ...s, _rosterStatus: 'active' }));
}

/** 특정 과제에서 지정 학생(특히 명단 삭제/휴지통 학생)을 교사가 수동으로 배당 제외 */
async function manualRemoveStudentFromAssignment(assignmentId, student, onRemoved) {
  if (!assignmentId || !student?.id) return;
  const statusNote = student._rosterStatus === 'deleted'
    ? ' (현재 학급 명단에서 삭제된 학생)'
    : student._rosterStatus === 'trashed'
      ? ' (현재 휴지통에 있는 학생)'
      : '';
  if (!confirm(`'${student.number}번 ${student.name}'${statusNote} 학생을 이 과제의 배당 대상에서 수동 삭제할까요?`)) {
    return;
  }
  await store.update((s) => {
    const target = (s.assignments || []).find((a) => a.id === assignmentId);
    if (!target) return;
    if (Array.isArray(target.targetStudentIds)) {
      target.targetStudentIds = target.targetStudentIds.filter((id) => id !== student.id);
    } else {
      target.targetStudentIds = (s.students || [])
        .filter((st) => !st.trashed && st.id !== student.id)
        .map((st) => st.id);
    }
    if (Array.isArray(target.assignedRoster)) {
      target.assignedRoster = target.assignedRoster.filter((r) => r.id !== student.id);
    }
    target.targetLocked = true;
  });
  wbSendSelectedIds.delete(student.id);
  if (selectedStudentId === student.id) selectedStudentId = null;
  await syncIfConnected();
  showToast({ title: `${student.name} 학생을 과제 배당에서 제외했습니다.`, tone: 'plus' });
  if (typeof onRemoved === 'function') onRemoved();
}

/** 교사 상태 변경 시 클라우드 초기 핸드셰이크 완료 상태이면 자동 동기화 */
async function syncIfConnected() {
  if (!isCloudReadyForPush()) return;
  try {
    const res = await syncTeacherStateToCloud(store.getState());
    if (res) await store.markCloudSynced(res.classId, res.rev, res.updatedAt);
  } catch (err) {
    console.warn('[CR2 Assignments] cloud sync failed:', err);
  }
}

/** 학생 제출물 총점 재계산 */
function recalcSubmissionTotal(submission) {
  const grades = submission?.questionGrades || {};
  let total = 0;
  let max = 0;
  let count = 0;
  for (const g of Object.values(grades)) {
    total += Number(g.score) || 0;
    max += Number(g.maxScore) || 0;
    count++;
  }
  return { total, max, count };
}

/** 교사용 과제 뷰 메인 렌더러 */
export function renderAssignmentsView(container) {
  if (!container) return;
  const state = store.getState();
  const assignments = state.assignments || [];

  if (activeAssignmentId && !assignments.some((a) => a.id === activeAssignmentId)) {
    activeAssignmentId = null;
  }

  if (activeAssignmentId) {
    renderAssignmentDetail(container, activeAssignmentId);
  } else {
    renderAssignmentsDashboard(container);
  }
}

// ============================================================
// 1. 과제 대시보드 (목록)
// ============================================================
function renderAssignmentsDashboard(container) {
  const state = store.getState();
  const activeStudents = state.students.filter((s) => !s.trashed);
  const activeIdSet = new Set(activeStudents.map((s) => s.id));
  const allAssignments = [...(state.assignments || [])].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  const submissions = state.submissions || {};

  const filtered = allAssignments.filter((a) => {
    if (filterStatus === 'open' && a.closed) return false;
    if (filterStatus === 'closed' && !a.closed) return false;
    if (filterType !== 'all' && a.kind !== filterType) return false;
    return true;
  });

  const cloudOn = isCloudConnected();
  const driveOn = Boolean(state.cloudConfig?.driveBridgeUrl);

  container.innerHTML = `
    <div class="asg-shell">
      <div class="asg-topbar">
        <div class="asg-title-group">
          <h2>📚 과제 · 워크시트 · AI 퀴즈</h2>
          <span class="asg-status-pill ${cloudOn ? 'is-on' : ''}">${cloudOn ? '☁️ 서버 연결됨' : '로컬 모드'}</span>
          <span class="asg-status-pill ${driveOn ? 'is-on' : ''}">${driveOn ? `📁 드라이브: ${escapeHtml(state.cloudConfig?.driveFolderName || '클래스레볼루션2')}` : '드라이브 미연결'}</span>
        </div>
        <div class="asg-top-actions">
          <button type="button" class="asg-btn is-outline" id="asg-btn-student-link">🔗 학생 접속 링크</button>
          <button type="button" class="asg-btn is-outline" id="asg-btn-server-cfg">⚙️ 서버·드라이브 설정</button>
          <button type="button" class="asg-btn is-primary" id="asg-btn-create">+ 새 과제 만들기</button>
        </div>
      </div>

      <div class="asg-filter-bar">
        <div class="asg-chip-group">
          ${[['all', '전체'], ['open', '진행 중'], ['closed', '마감됨']].map(([k, lbl]) => `
            <button type="button" class="asg-chip ${filterStatus === k ? 'is-active' : ''}" data-filter-status="${k}">${lbl}</button>
          `).join('')}
        </div>
        <div class="asg-chip-group">
          ${[['all', '모든 유형'], ['worksheet', '📝 워크시트'], ['quiz', '⚡ AI 퀴즈'], ['general', '📎 일반과제']].map(([k, lbl]) => `
            <button type="button" class="asg-chip ${filterType === k ? 'is-active' : ''}" data-filter-type="${k}">${lbl}</button>
          `).join('')}
        </div>
      </div>

      <div class="asg-list-scroll">
        ${filtered.length === 0 ? `
          <div class="asg-empty">
            <div class="asg-empty-icon">📝</div>
            <h3>아직 등록된 과제가 없습니다</h3>
            <p>우측 상단 <strong>[+ 새 과제 만들기]</strong>로 배경지 워크시트, 외부 AI CSV 퀴즈, 일반 과제를 출제해 보세요.</p>
          </div>
        ` : `
          <div class="asg-card-grid">
            ${filtered.map((a) => {
              const targetStudents = getTargetStudentsForAssignment(state, a);
              const subMap = submissions[a.id] || {};
              const submittedCnt = targetStudents.filter((s) => Boolean(subMap[s.id])).length;
              const gradedCnt = targetStudents.filter((s) => subMap[s.id]?.status === 'graded').length;
              const totalCnt = targetStudents.length;
              const retainedRemovedCnt = targetStudents.filter((s) => s._rosterStatus !== 'active').length;
              const differsFromCurrentRoster = totalCnt !== activeStudents.length || targetStudents.some((s) => !activeIdSet.has(s.id));
              const pct = totalCnt > 0 ? Math.round((submittedCnt / totalCnt) * 100) : 0;
              const kindLabel = a.kind === 'worksheet' ? '📝 워크시트' : a.kind === 'quiz' ? (a.quizMode === 'live' ? '⚡ 실시간 퀴즈' : '⚡ 퀴즈과제') : '📎 일반과제';
              return `
                <article class="asg-card ${a.closed ? 'is-closed' : ''}" data-open-asg="${a.id}">
                  <div class="asg-card-head">
                    <span class="asg-kind-badge is-${a.kind}">${kindLabel}</span>
                    ${a.subject ? `<span class="asg-subj-tag">${escapeHtml(a.subject)}</span>` : ''}
                    ${differsFromCurrentRoster ? `<span class="asg-subj-tag" style="background:#fff3cd;color:#8a5d00;">지정 ${totalCnt}명</span>` : `<span class="asg-subj-tag" style="background:#eef5ff;color:#1b62ba;">배당 ${totalCnt}명 고정</span>`}
                    ${retainedRemovedCnt > 0 ? `<span class="asg-subj-tag" style="background:#fde8ec;color:#b4233c;" title="명단에서 삭제/제외되었으나 수동 삭제 전까지 배당 유지 중인 학생">이전명단 ${retainedRemovedCnt}명 유지</span>` : ''}
                    ${a.closed ? `<span class="asg-closed-tag">마감</span>` : ''}
                  </div>
                  <h3 class="asg-card-title">${escapeHtml(a.title)}</h3>
                  <p class="asg-card-desc">${escapeHtml(a.description || '안내 설명 없음')}</p>
                  <div class="asg-progress-wrap">
                    <div class="asg-progress-meta">
                      <span>제출 <strong>${submittedCnt}</strong> / ${totalCnt}명 (채점 ${gradedCnt}명)</span>
                      <span>${pct}%</span>
                    </div>
                    <div class="asg-progress-track"><div class="asg-progress-fill" style="width:${pct}%"></div></div>
                  </div>
                  <div class="asg-card-foot">
                    <span class="asg-due">${a.dueDate ? `마감: ${escapeHtml(a.dueDate)}` : '마감 없음'}</span>
                    <div class="asg-card-btns">
                      <button type="button" class="asg-mini-btn" data-edit-asg="${a.id}">수정</button>
                      <button type="button" class="asg-mini-btn" data-toggle-close="${a.id}">${a.closed ? '다시열기' : '마감'}</button>
                      <button type="button" class="asg-mini-btn is-danger" data-del-asg="${a.id}">삭제</button>
                    </div>
                  </div>
                </article>
              `;
            }).join('')}
          </div>
        `}
      </div>
    </div>
  `;

  container.querySelector('#asg-btn-create').onclick = () => openAssignmentEditorModal(null, () => renderAssignmentsView(container));
  container.querySelector('#asg-btn-server-cfg').onclick = () => openCloudDriveSettingsModal(() => renderAssignmentsView(container));
  container.querySelector('#asg-btn-student-link').onclick = () => openStudentLinkModal();

  container.querySelectorAll('[data-filter-status]').forEach((b) => {
    b.onclick = () => { filterStatus = b.dataset.filterStatus; renderAssignmentsDashboard(container); };
  });
  container.querySelectorAll('[data-filter-type]').forEach((b) => {
    b.onclick = () => { filterType = b.dataset.filterType; renderAssignmentsDashboard(container); };
  });

  container.querySelectorAll('[data-open-asg]').forEach((card) => {
    card.onclick = (e) => {
      if (e.target.closest('button')) return;
      activeAssignmentId = card.dataset.openAsg;
      detailTab = 'overview';
      selectedStudentId = null;
      activeQuestionId = null;
      selectedGradeStudentIds.clear();
      renderAssignmentsView(container);
    };
  });
  container.querySelectorAll('[data-edit-asg]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const target = allAssignments.find((x) => x.id === btn.dataset.editAsg);
      if (target) openAssignmentEditorModal(target, () => renderAssignmentsView(container));
    };
  });
  container.querySelectorAll('[data-toggle-close]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      await store.update((s) => {
        const target = (s.assignments || []).find((x) => x.id === btn.dataset.toggleClose);
        if (target) target.closed = !target.closed;
      });
      await syncIfConnected();
      renderAssignmentsDashboard(container);
    };
  });
  container.querySelectorAll('[data-del-asg]').forEach((btn) => {
    btn.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm('이 과제와 제출 기록을 삭제할까요?')) return;
      await store.update((s) => {
        s.assignments = (s.assignments || []).filter((x) => x.id !== btn.dataset.delAsg);
        if (s.submissions) delete s.submissions[btn.dataset.delAsg];
      });
      await syncIfConnected();
      renderAssignmentsDashboard(container);
    };
  });
}

// ============================================================
// 2. 과제 출제 / 수정 모달 (워크시트 · 일반 · AI CSV 퀴즈)
// ============================================================
function openAssignmentEditorModal(existing, onSaved) {
  const state = store.getState();
  const modalRoot = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const close = () => backdrop.remove();

  let kind = existing?.kind || 'worksheet';
  let bgPreset = existing?.template?.preset || 'blank';
  let templatePages = Array.isArray(existing?.template?.pages) && existing.template.pages.length > 0
    ? structuredClone(existing.template.pages)
    : (existing?.template?.imageUrl ? [{ pageIndex: 0, imageUrl: existing.template.imageUrl, width: 1200, height: 850 }] : []);
  let bgFileName = existing?.template?.fileName || '';
  let allowedTools = { ...DEFAULT_ALLOWED_TOOLS, ...(existing?.allowedTools || {}) };
  let quizQuestions = Array.isArray(existing?.quiz?.questions) ? structuredClone(existing.quiz.questions) : [];
  let quizMode = existing?.quizMode || 'self'; // 'self' | 'live'
  let showExplainImmediately = existing?.quiz?.showExplainImmediately !== false;
  const allActiveStudents = state.students.filter((s) => !s.trashed).sort((a, b) => a.number - b.number);
  const allActiveIdSet = new Set(allActiveStudents.map((s) => s.id));
  const allGroups = [...(state.groups || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  // 새 과제는 출제 시점의 활성 명단 전체를 기본 선택(고정), 수정 시에는 기존 고정된 targetStudentIds(삭제된 학생 포함) 그대로 복원
  const initialIds = existing?.id
    ? (Array.isArray(existing.targetStudentIds) ? existing.targetStudentIds : allActiveStudents.map((s) => s.id))
    : allActiveStudents.map((s) => s.id);
  let targetSelected = new Set(initialIds);

  // 기존 과제에 배당되어 있었으나 현재 활성 명단에서 제외(휴지통/영구삭제/명단교체)된 학생 목록 추출
  const allStudentsById = new Map((state.students || []).map((s) => [s.id, s]));
  const prevSnapById = new Map(
    (Array.isArray(existing?.assignedRoster) ? existing.assignedRoster : []).map((r) => [r.id, r])
  );
  const retainedRemovedStudents = initialIds
    .filter((sid) => !allActiveIdSet.has(sid))
    .map((sid, idx) => {
      const live = allStudentsById.get(sid);
      if (live) {
        return { ...toAssignedRosterEntry(live, idx), _rosterStatus: 'trashed' };
      }
      const snap = prevSnapById.get(sid) || {
        id: sid,
        number: idx + 1,
        name: '삭제된 학생',
        gender: 'F',
        avatarId: 1,
        groupId: null,
      };
      return { ...snap, _rosterStatus: 'deleted' };
    });
  let showTargetPicker = Boolean(existing?.id) || retainedRemovedStudents.length > 0;

  const renderModal = () => {
    backdrop.innerHTML = `
      <form class="dialog-card is-wide asg-editor-dialog">
        <div class="dialog-header">
          <h2>${existing?.id ? '과제 수정' : '새 과제 만들기'}</h2>
          <button type="button" class="dialog-close">&times;</button>
        </div>
        <div class="dialog-body asg-editor-body">
          <div class="asg-kind-tabs">
            <button type="button" class="asg-kind-tab ${kind === 'worksheet' ? 'is-active' : ''}" data-kind="worksheet">📝 워크시트 (배경지 + 도구제한)</button>
            <button type="button" class="asg-kind-tab ${kind === 'quiz' ? 'is-active' : ''}" data-kind="quiz">⚡ 상호작용 AI 퀴즈 (CSV)</button>
            <button type="button" class="asg-kind-tab ${kind === 'general' ? 'is-active' : ''}" data-kind="general">📎 일반 과제 (글·사진·링크)</button>
          </div>

          <div class="field-row">
            <label class="field-label" style="flex:2;">
              <span>과제 제목</span>
              <input type="text" name="title" maxlength="60" value="${escapeAttr(existing?.title || '')}" placeholder="예: 3단원 분수의 덧셈 학습지" required>
            </label>
            <label class="field-label" style="flex:1;">
              <span>과목 / 분류</span>
              <input type="text" name="subject" maxlength="20" value="${escapeAttr(existing?.subject || '')}" placeholder="예: 수학, 국어">
            </label>
          </div>

          <label class="field-label">
            <span>과제 안내 설명</span>
            <textarea name="description" rows="2" placeholder="학생에게 보여줄 수행 안내를 입력하세요.">${escapeHtml(existing?.description || '')}</textarea>
          </label>

          <div class="field-row">
            <label class="field-label">
              <span>마감일 (선택)</span>
              <input type="date" name="dueDate" value="${escapeAttr(existing?.dueDate || '')}">
            </label>
            <label class="field-label">
              <span>완료 보상 으쓱 점수</span>
              <input type="number" name="rewardPoints" min="0" max="20" value="${Number(existing?.rewardPoints ?? 1)}">
            </label>
            <label class="field-label">
              <span>공개 범위</span>
              <select name="visibility">
                <option value="private" ${existing?.visibility !== 'shared' ? 'selected' : ''}>교사만 보기 (비공개)</option>
                <option value="shared" ${existing?.visibility === 'shared' ? 'selected' : ''}>우리 반 공유 (친구 작품 보기)</option>
              </select>
            </label>
          </div>

          <div class="asg-subpanel">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
              <div>
                <h4 style="margin:0;">🎯 지정 대상 학생 (${targetSelected.size}명 배당 고정)</h4>
                <p class="asg-hint" style="margin:3px 0 0;">출제 후 학급 명단이 바뀌어도 현재 지정된 학생에게만 배당되며, 삭제된 학생도 수동 해제 전까지 유지됩니다.</p>
              </div>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                <button type="button" class="asg-chip ${allActiveStudents.length > 0 && allActiveStudents.every((s) => targetSelected.has(s.id)) && targetSelected.size === allActiveStudents.length ? 'is-active' : ''}" id="btn-asg-sel-cur-all">현재 명단 전체 (${allActiveStudents.length}명)</button>
                <button type="button" class="asg-chip ${showTargetPicker ? 'is-active' : ''}" id="btn-asg-toggle-picker">${showTargetPicker ? '지정학생 목록 접기' : '지정학생 개별 수정'}</button>
              </div>
            </div>
            ${showTargetPicker ? `
              <div style="display:flex;gap:5px;flex-wrap:wrap;align-items:center;margin:8px 0 6px;">
                <button type="button" class="asg-mini-btn" id="btn-asg-add-cur-all">+ 현재 명단 모두 포함</button>
                <button type="button" class="asg-mini-btn" id="btn-asg-clear-cur-all">현재 명단 모두 해제</button>
                ${allGroups.map((g) => `<button type="button" class="asg-mini-btn" data-tgrp="${g.id}">${escapeHtml(g.name)}</button>`).join('')}
              </div>
              <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(104px,1fr));gap:5px;max-height:126px;overflow-y:auto;">
                ${allActiveStudents.map((st) => `
                  <label style="display:flex;align-items:center;gap:5px;font-size:12px;font-weight:700;padding:5px 7px;border-radius:6px;background:${targetSelected.has(st.id) ? '#fff3b0' : '#fff'};border:1px solid #e0dacb;cursor:pointer;">
                    <input type="checkbox" data-tst="${st.id}" ${targetSelected.has(st.id) ? 'checked' : ''}>
                    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${st.number}. ${escapeHtml(st.name)}</span>
                  </label>
                `).join('')}
              </div>
            ` : ''}
            ${retainedRemovedStudents.length > 0 ? `
              <div style="margin-top:8px;padding:8px 10px;border-radius:8px;background:#fff6f7;border:1px solid #f3c4cd;">
                <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
                  <strong style="font-size:12px;color:#a8223b;">📌 명단 변경·삭제 후에도 배당 유지 중인 이전 학생 (${retainedRemovedStudents.filter((r) => targetSelected.has(r.id)).length} / ${retainedRemovedStudents.length}명)</strong>
                  <button type="button" class="asg-mini-btn is-danger" id="btn-asg-purge-removed">삭제된 학생 일괄 배당 제외</button>
                </div>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  ${retainedRemovedStudents.map((st) => `
                    <label style="display:inline-flex;align-items:center;gap:5px;font-size:12px;font-weight:700;padding:4px 8px;border-radius:6px;background:${targetSelected.has(st.id) ? '#ffe4e9' : '#f5f5f5'};border:1px solid ${targetSelected.has(st.id) ? '#eb99a8' : '#dcdcdc'};cursor:pointer;">
                      <input type="checkbox" data-tst-removed="${st.id}" ${targetSelected.has(st.id) ? 'checked' : ''}>
                      <span>${st.number}번 ${escapeHtml(st.name)} <small style="color:#a8223b;">(${st._rosterStatus === 'trashed' ? '휴지통' : '명단삭제'})</small></span>
                    </label>
                  `).join('')}
                </div>
              </div>
            ` : ''}
          </div>

          ${kind === 'worksheet' ? `
            <div class="asg-subpanel">
              <h4>📄 템플릿(배경지) 설정 <small>— 이미지(복수) · PDF · HWPX 여러 쪽 지원 · 과제당 1회 저장</small></h4>
              <div class="asg-bg-presets">
                ${BUILTIN_BACKGROUNDS.map((bg) => `
                  <button type="button" class="asg-chip ${templatePages.length === 0 && bgPreset === bg.id ? 'is-active' : ''}" data-bg-preset="${bg.id}">${bg.label}</button>
                `).join('')}
                <label class="asg-chip is-upload">
                  📂 이미지 · PDF · HWPX 올리기
                  <input type="file" id="asg-bg-upload" accept="image/*,.pdf,.hwpx" multiple hidden>
                </label>
                ${templatePages.length > 0 ? `<button type="button" class="asg-chip is-danger" id="asg-bg-clear">배경지 초기화 (${templatePages.length}쪽)</button>` : ''}
              </div>
              ${templatePages.length > 0 ? `
                <div style="display:flex;gap:8px;overflow-x:auto;margin-top:8px;padding-bottom:4px;">
                  ${templatePages.map((p, idx) => `
                    <div style="position:relative;flex:none;border:1px solid #d8d2c3;border-radius:7px;background:#fff;padding:4px;text-align:center;">
                      <img src="${escapeAttr(p.imageUrl)}" alt="${idx + 1}쪽" style="height:96px;display:block;border-radius:4px;">
                      <span style="font-size:11px;font-weight:800;color:#5b5244;">${idx + 1}쪽</span>
                      <button type="button" data-del-bgpage="${idx}" style="position:absolute;top:2px;right:2px;width:18px;height:18px;border-radius:50%;background:#df3357;color:#fff;font-size:11px;">&times;</button>
                    </div>
                  `).join('')}
                </div>
              ` : ''}

              <h4 style="margin-top:12px;">🔒 학생 허용 도구 제한 (체크한 도구만 학생 화면에 표시)</h4>
              <div class="asg-tool-checks">
                <label><input type="checkbox" data-allow-tool="pen" ${allowedTools.pen ? 'checked' : ''}> ✏️ 펜</label>
                <label><input type="checkbox" data-allow-tool="highlighter" ${allowedTools.highlighter ? 'checked' : ''}> 🖍️ 형광펜</label>
                <label><input type="checkbox" data-allow-tool="text" ${allowedTools.text ? 'checked' : ''}> 🔤 텍스트</label>
                <label><input type="checkbox" data-allow-tool="eraser" ${allowedTools.eraser ? 'checked' : ''}> 🧽 지우개</label>
                <label><input type="checkbox" data-allow-tool="photo" ${allowedTools.photo ? 'checked' : ''}> 📷 추가 사진 첨부</label>
              </div>
            </div>
          ` : ''}

          ${kind === 'quiz' ? `
            <div class="asg-subpanel">
              <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
                <h4>⚡ 외부 AI 연동 CSV 퀴즈 (객관식 · OX · 단답형)</h4>
                <div style="display:flex;gap:6px;flex-wrap:wrap;">
                  <button type="button" class="asg-btn is-outline is-sm" id="btn-dl-quiz-csv">📥 AI 양식 CSV 다운로드</button>
                  <button type="button" class="asg-btn is-outline is-sm" id="btn-copy-ai-prompt">📋 AI 작업 지침 프롬프트 복사</button>
                </div>
              </div>
              <p class="asg-hint">수업 참고자료와 함께 위 양식 CSV + 지침 프롬프트를 외부 AI(ChatGPT/Gemini 등)에 전달한 뒤, 생성된 CSV를 아래에 올리거나 붙여넣으세요.</p>

              <div class="field-row" style="margin-bottom:8px;">
                <label class="field-label">
                  <span>진행 방식</span>
                  <select id="asg-quiz-mode">
                    <option value="self" ${quizMode === 'self' ? 'selected' : ''}>개인과제형 (학생이 자기 속도로 풀이)</option>
                    <option value="live" ${quizMode === 'live' ? 'selected' : ''}>실시간 퀴즈형 (교사가 문항씩 실시간 진행)</option>
                  </select>
                </label>
                <label style="display:flex;align-items:center;gap:6px;font-size:13px;font-weight:700;padding-top:18px;">
                  <input type="checkbox" id="asg-quiz-explain" ${showExplainImmediately ? 'checked' : ''}>
                  <span>제출 후 정답·해설 즉시 공개</span>
                </label>
              </div>

              <div style="display:flex;gap:8px;align-items:center;margin-bottom:6px;">
                <label class="asg-btn is-outline is-sm" style="cursor:pointer;">
                  📂 CSV 파일 불러오기
                  <input type="file" id="asg-quiz-csv-file" accept=".csv,text/csv,text/plain" hidden>
                </label>
                <button type="button" class="asg-btn is-primary is-sm" id="btn-parse-quiz-csv">아래 텍스트 CSV 적용</button>
                <span class="asg-hint" style="margin:0;">현재 문항: <strong>${quizQuestions.length}문항</strong></span>
              </div>
              <textarea id="asg-quiz-csv-text" rows="4" placeholder="외부 AI가 생성한 CSV 텍스트를 여기에 그대로 붙여넣고 [아래 텍스트 CSV 적용]을 누르세요."></textarea>

              ${quizQuestions.length > 0 ? `
                <div class="asg-quiz-preview">
                  ${quizQuestions.map((q, idx) => `
                    <div class="asg-quiz-item">
                      <span class="asg-q-badge">${idx + 1}번 · ${q.type === 'choice' ? '객관식' : q.type === 'ox' ? 'OX' : '단답형'} (${q.points}점)</span>
                      <strong>${escapeHtml(q.prompt)}</strong>
                      <span class="asg-q-ans">정답: ${escapeHtml(q.answer)}</span>
                      <button type="button" class="asg-mini-btn is-danger" data-del-q="${idx}">삭제</button>
                    </div>
                  `).join('')}
                </div>
              ` : ''}
            </div>
          ` : ''}

          ${kind === 'general' ? `
            <div class="asg-subpanel">
              <h4>📎 일반 과제 제출 안내</h4>
              <p class="asg-hint">학생이 텍스트, 사진/파일(구글 드라이브 <strong>${escapeHtml(state.cloudConfig?.driveFolderName || '클래스레볼루션2')}</strong> 폴더 자동 저장), 링크를 제출할 수 있습니다.</p>
            </div>
          ` : ''}
        </div>
        <div class="dialog-footer">
          <button type="button" class="btn-ghost" data-cancel>취소</button>
          <button type="submit" class="btn-yellow">${existing?.id ? '과제 수정 저장' : '과제 출제하기'}</button>
        </div>
      </form>
    `;

    backdrop.querySelector('.dialog-close').onclick = close;
    backdrop.querySelector('[data-cancel]').onclick = close;
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };

    const keepFormValues = () => {
      const f = backdrop.querySelector('form');
      if (!f) return;
      existing = {
        ...(existing || {}),
        title: f.elements.title?.value || '',
        subject: f.elements.subject?.value || '',
        description: f.elements.description?.value || '',
        dueDate: f.elements.dueDate?.value || '',
        rewardPoints: Number(f.elements.rewardPoints?.value ?? 1),
        visibility: f.elements.visibility?.value || 'private',
      };
    };

    backdrop.querySelectorAll('[data-kind]').forEach((b) => {
      b.onclick = () => { keepFormValues(); kind = b.dataset.kind; renderModal(); };
    });

    const selCurAllBtn = backdrop.querySelector('#btn-asg-sel-cur-all');
    if (selCurAllBtn) {
      selCurAllBtn.onclick = () => {
        keepFormValues();
        const keptRemoved = retainedRemovedStudents.filter((r) => targetSelected.has(r.id)).map((r) => r.id);
        targetSelected = new Set([...allActiveStudents.map((s) => s.id), ...keptRemoved]);
        renderModal();
      };
    }
    const togglePickerBtn = backdrop.querySelector('#btn-asg-toggle-picker');
    if (togglePickerBtn) {
      togglePickerBtn.onclick = () => {
        keepFormValues();
        showTargetPicker = !showTargetPicker;
        renderModal();
      };
    }
    const addCurAllBtn = backdrop.querySelector('#btn-asg-add-cur-all');
    if (addCurAllBtn) {
      addCurAllBtn.onclick = () => {
        keepFormValues();
        allActiveStudents.forEach((s) => targetSelected.add(s.id));
        renderModal();
      };
    }
    const clearCurAllBtn = backdrop.querySelector('#btn-asg-clear-cur-all');
    if (clearCurAllBtn) {
      clearCurAllBtn.onclick = () => {
        keepFormValues();
        allActiveStudents.forEach((s) => targetSelected.delete(s.id));
        renderModal();
      };
    }
    const purgeRemovedBtn = backdrop.querySelector('#btn-asg-purge-removed');
    if (purgeRemovedBtn) {
      purgeRemovedBtn.onclick = () => {
        keepFormValues();
        retainedRemovedStudents.forEach((r) => targetSelected.delete(r.id));
        renderModal();
      };
    }
    backdrop.querySelectorAll('[data-tgrp]').forEach((b) => {
      b.onclick = () => {
        const gid = b.dataset.tgrp;
        const members = allActiveStudents.filter((s) => s.groupId === gid);
        const allIn = members.length > 0 && members.every((m) => targetSelected.has(m.id));
        if (allIn) members.forEach((m) => targetSelected.delete(m.id));
        else members.forEach((m) => targetSelected.add(m.id));
        keepFormValues();
        renderModal();
      };
    });
    backdrop.querySelectorAll('[data-tst], [data-tst-removed]').forEach((chk) => {
      chk.onchange = () => {
        const sid = chk.dataset.tst || chk.dataset.tstRemoved;
        if (chk.checked) targetSelected.add(sid);
        else targetSelected.delete(sid);
        keepFormValues();
        renderModal();
      };
    });

    if (kind === 'worksheet') {
      backdrop.querySelectorAll('[data-bg-preset]').forEach((b) => {
        b.onclick = () => { keepFormValues(); bgPreset = b.dataset.bgPreset; templatePages = []; bgFileName = ''; renderModal(); };
      });
      const bgClear = backdrop.querySelector('#asg-bg-clear');
      if (bgClear) bgClear.onclick = () => { keepFormValues(); templatePages = []; bgFileName = ''; renderModal(); };
      backdrop.querySelectorAll('[data-del-bgpage]').forEach((b) => {
        b.onclick = () => {
          keepFormValues();
          templatePages.splice(Number(b.dataset.delBgpage), 1);
          templatePages.forEach((p, idx) => { p.pageIndex = idx; });
          renderModal();
        };
      });

      const bgInput = backdrop.querySelector('#asg-bg-upload');
      if (bgInput) {
        bgInput.onchange = async () => {
          const files = bgInput.files;
          if (!files || files.length === 0) return;
          keepFormValues();
          try {
            showToast({ title: '배경지(이미지·PDF·HWPX)를 페이지로 변환하는 중...' });
            const cfg = store.getState().cloudConfig || {};
            const imported = await importTemplateFiles(files, {
              driveBridgeUrl: cfg.driveBridgeUrl || '',
              driveFolderName: cfg.driveFolderName || '클래스레볼루션2',
              assignmentTitle: existing?.title || '배경지_템플릿',
            });
            if (imported.length === 0) {
              showToast({ title: '지원하지 않는 파일 형식입니다.', tone: 'minus' });
              return;
            }
            const startIdx = templatePages.length;
            imported.forEach((p, i) => templatePages.push({ ...p, pageIndex: startIdx + i }));
            bgFileName = files[0].name;
            showToast({ title: `배경지 ${imported.length}쪽을 추가했습니다! (총 ${templatePages.length}쪽)`, tone: 'plus' });
            renderModal();
          } catch (err) {
            showToast({ title: '배경지 변환 실패', detail: err.message, tone: 'minus' });
          }
        };
      }

      backdrop.querySelectorAll('[data-allow-tool]').forEach((chk) => {
        chk.onchange = () => { allowedTools[chk.dataset.allowTool] = chk.checked; };
      });
    }

    if (kind === 'quiz') {
      backdrop.querySelector('#btn-dl-quiz-csv').onclick = () => {
        downloadQuizTemplateCsv();
        showToast({ title: 'AI 퀴즈 양식 CSV를 다운로드했습니다!', tone: 'plus' });
      };
      backdrop.querySelector('#btn-copy-ai-prompt').onclick = async () => {
        try {
          await navigator.clipboard.writeText(AI_QUIZ_PROMPT);
          showToast({ title: 'AI 작업 지침 프롬프트를 복사했습니다!', tone: 'plus' });
        } catch {
          prompt('아래 지침 프롬프트를 복사하세요:', AI_QUIZ_PROMPT);
        }
      };
      backdrop.querySelector('#asg-quiz-mode').onchange = (e) => { quizMode = e.target.value; };
      backdrop.querySelector('#asg-quiz-explain').onchange = (e) => { showExplainImmediately = e.target.checked; };

      const applyCsv = (txt) => {
        const res = parseQuizCsv(txt);
        if (res.questions.length === 0) {
          showToast({ title: 'CSV 파싱 실패', detail: res.errors.join(' '), tone: 'minus' });
          return;
        }
        keepFormValues();
        quizQuestions = res.questions;
        showToast({ title: `${quizQuestions.length}개 문항을 불러왔습니다!`, tone: 'plus' });
        renderModal();
      };

      backdrop.querySelector('#btn-parse-quiz-csv').onclick = () => {
        applyCsv(backdrop.querySelector('#asg-quiz-csv-text').value);
      };
      backdrop.querySelector('#asg-quiz-csv-file').onchange = async (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        const txt = await f.text();
        applyCsv(txt);
      };
      backdrop.querySelectorAll('[data-del-q]').forEach((b) => {
        b.onclick = () => {
          keepFormValues();
          quizQuestions.splice(Number(b.dataset.delQ), 1);
          quizQuestions.forEach((q, i) => { q.number = i + 1; q.id = `q-${i + 1}`; });
          renderModal();
        };
      });
    }

    backdrop.querySelector('form').onsubmit = async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const title = String(fd.get('title') || '').trim();
      if (!title) return;
      if (kind === 'quiz' && quizQuestions.length === 0) {
        showToast({ title: '퀴즈 문항이 없습니다. CSV를 먼저 불러와 주세요.', tone: 'minus' });
        return;
      }

      if (targetSelected.size === 0) {
        showToast({ title: '배포 대상 학생을 1명 이상 지정해 주세요.', tone: 'minus' });
        return;
      }

      const finalTargetIds = Array.from(targetSelected);
      const latestStudentsById = new Map((store.getState().students || []).map((s) => [s.id, s]));
      const finalAssignedRoster = finalTargetIds.map((sid, idx) => {
        const live = latestStudentsById.get(sid);
        if (live) return toAssignedRosterEntry(live, idx);
        return prevSnapById.get(sid) || {
          id: sid,
          number: idx + 1,
          name: '삭제된 학생',
          gender: 'F',
          avatarId: 1,
          groupId: null,
        };
      });

      const payload = {
        id: existing?.id || uid('asg'),
        kind,
        title,
        subject: String(fd.get('subject') || '').trim(),
        description: String(fd.get('description') || '').trim(),
        dueDate: String(fd.get('dueDate') || '').trim(),
        rewardPoints: Math.max(0, Math.min(20, Math.trunc(Number(fd.get('rewardPoints') || 0)))),
        visibility: String(fd.get('visibility') || 'private'),
        targetLocked: true,
        targetStudentIds: finalTargetIds,
        assignedRoster: finalAssignedRoster,
        checklistLinkMode: existing?.checklistLinkMode || 'check', // 'check' | 'score'
        closed: Boolean(existing?.closed),
        createdAt: existing?.createdAt || Date.now(),
        template: kind === 'worksheet' ? {
          preset: bgPreset,
          imageUrl: templatePages[0]?.imageUrl || '',
          pages: templatePages,
          fileName: bgFileName,
          width: templatePages[0]?.width || 1200,
          height: templatePages[0]?.height || 850,
        } : null,
        allowedTools: kind === 'worksheet' ? { ...allowedTools } : null,
        regions: Array.isArray(existing?.regions) ? existing.regions : [],
        quizMode: kind === 'quiz' ? quizMode : null,
        quiz: kind === 'quiz' ? { questions: quizQuestions, showExplainImmediately } : null,
        liveQuiz: kind === 'quiz' ? (existing?.liveQuiz || { active: false, currentIndex: 0, revealAnswer: false }) : null,
      };

      await store.update((s) => {
        if (!Array.isArray(s.assignments)) s.assignments = [];
        const idx = s.assignments.findIndex((x) => x.id === payload.id);
        if (idx >= 0) s.assignments[idx] = payload;
        else s.assignments.unshift(payload);
      });
      await syncIfConnected();
      showToast({ title: existing?.id ? '과제가 수정되었습니다!' : '새 과제가 출제되었습니다!', tone: 'plus' });
      close();
      if (typeof onSaved === 'function') onSaved();
    };
  };

  modalRoot.appendChild(backdrop);
  renderModal();
}

// ============================================================
// 3. 과제 상세 · 학생별 채점 · 문항별 영역 크롭 채점 · 실시간 퀴즈
// ============================================================
function renderAssignmentDetail(container, assignmentId) {
  const state = store.getState();
  const asg = (state.assignments || []).find((a) => a.id === assignmentId);
  if (!asg) {
    activeAssignmentId = null;
    renderAssignmentsDashboard(container);
    return;
  }

  const students = getTargetStudentsForAssignment(state, asg);
  const subMap = (state.submissions && state.submissions[asg.id]) || {};
  const submittedStudents = students.filter((s) => Boolean(subMap[s.id]));
  const linkMode = asg.checklistLinkMode === 'score' ? 'score' : 'check';

  container.innerHTML = `
    <div class="asg-shell">
      <div class="asg-detail-header">
        <button type="button" class="asg-btn is-outline" id="asg-btn-back">← 과제 목록</button>
        <div class="asg-detail-title">
          <h2>${escapeHtml(asg.title)}</h2>
          <span class="asg-detail-meta">제출 ${submittedStudents.length} / ${students.length}명${asg.dueDate ? ` · 마감 ${escapeHtml(asg.dueDate)}` : ''}${Array.isArray(asg.targetStudentIds) && asg.targetStudentIds.length > 0 ? ' · 일부 배포' : ''}</span>
        </div>
        <div class="asg-detail-tabs">
          <button type="button" class="asg-tab ${detailTab === 'overview' ? 'is-active' : ''}" data-dtab="overview">학생별 채점</button>
          ${asg.kind === 'worksheet' || asg.kind === 'quiz' ? `
            <button type="button" class="asg-tab ${detailTab === 'byQuestion' ? 'is-active' : ''}" data-dtab="byQuestion">✂️ 문항별 채점</button>
          ` : ''}
          ${asg.kind === 'quiz' ? `
            <button type="button" class="asg-tab ${detailTab === 'liveQuiz' ? 'is-active' : ''}" data-dtab="liveQuiz">⚡ 실시간 퀴즈</button>
          ` : ''}
        </div>
        <div class="asg-top-actions">
          <button type="button" class="asg-btn is-outline is-sm" id="asg-btn-edit-targets">🎯 지정학생·수정</button>
          <button type="button" class="asg-btn is-outline is-sm" id="asg-btn-export-chk">체크표 연동 (${linkMode === 'score' ? '점수' : '체크'})</button>
          <button type="button" class="asg-btn is-primary is-sm" id="asg-btn-bulk-reward">★ 제출자 일괄 으쓱</button>
        </div>
      </div>

      <div class="asg-detail-body" id="asg-detail-body"></div>
    </div>
  `;

  container.querySelector('#asg-btn-back').onclick = () => {
    activeAssignmentId = null;
    wbSendSelectedIds.clear();
    renderAssignmentsDashboard(container);
  };
  container.querySelectorAll('[data-dtab]').forEach((b) => {
    b.onclick = () => {
      detailTab = b.dataset.dtab;
      selectedGradeStudentIds.clear();
      renderAssignmentDetail(container, asg.id);
    };
  });

  // 지정학생 및 과제 설정 수정 모달 바로 열기
  container.querySelector('#asg-btn-edit-targets').onclick = () => {
    openAssignmentEditorModal(asg, () => renderAssignmentDetail(container, asg.id));
  };

  // 체크표 연동 (체크표 제출여부 ↔ 점수 자동 입력 선택 및 중간 변경)
  container.querySelector('#asg-btn-export-chk').onclick = () => {
    openChecklistLinkModal(asg, students, subMap, () => renderAssignmentDetail(container, asg.id));
  };

  // 제출자 일괄 으쓱 부여 (미지급 활성 학생만)
  container.querySelector('#asg-btn-bulk-reward').onclick = async () => {
    const pts = Math.max(1, Number(asg.rewardPoints) || 1);
    const targets = submittedStudents.filter((st) => !subMap[st.id]?.rewardGiven && st._rosterStatus === 'active');
    if (targets.length === 0) {
      showToast({ title: '보상 점수를 줄 미지급 제출자가 없습니다.' });
      return;
    }
    if (!confirm(`제출 완료 학생 ${targets.length}명에게 으쓱 +${pts}점을 일괄 부여할까요?`)) return;
    const outcome = await applyStudentScoreBatch({
      studentIds: targets.map((t) => t.id),
      delta: pts,
      reason: `과제 완료: ${asg.title}`,
    });
    await store.update((s) => {
      if (!s.submissions[asg.id]) s.submissions[asg.id] = {};
      for (const t of targets) {
        if (s.submissions[asg.id][t.id]) s.submissions[asg.id][t.id].rewardGiven = true;
      }
    });
    for (const t of targets) {
      await pushSubmissionToCloud(asg.id, t.id, store.getState().submissions[asg.id][t.id]);
    }
    await syncIfConnected();
    presentOutcome(outcome);
    renderAssignmentDetail(container, asg.id);
  };

  const bodyEl = container.querySelector('#asg-detail-body');
  if (detailTab === 'overview') {
    renderStudentOverviewTab(bodyEl, asg, students, subMap, () => renderAssignmentDetail(container, asg.id));
  } else if (detailTab === 'byQuestion') {
    renderByQuestionGradingTab(bodyEl, asg, students, subMap, () => renderAssignmentDetail(container, asg.id));
  } else if (detailTab === 'liveQuiz') {
    renderLiveQuizTab(bodyEl, asg, students, subMap, () => renderAssignmentDetail(container, asg.id));
  }
}

/** 체크표 연동 모달 — 체크표(제출 여부) ↔ 점수(채점 점수 자동 입력) 선택 및 중간 변경 */
function openChecklistLinkModal(asg, students, subMap, onUpdated) {
  const modalRoot = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const close = () => backdrop.remove();
  const currentMode = asg.checklistLinkMode === 'score' ? 'score' : 'check';
  const today = todayIso();

  backdrop.innerHTML = `
    <div class="dialog-card">
      <div class="dialog-header">
        <h2>☑️ 체크표 연동 설정</h2>
        <button type="button" class="dialog-close">&times;</button>
      </div>
      <div class="dialog-body">
        <p class="asg-hint">체크표에 반영할 방식을 선택하세요. <strong>중간에 언제든 체크표 ↔ 점수로 변경</strong>할 수 있습니다.</p>
        <div style="display:flex;flex-direction:column;gap:10px;margin:12px 0;">
          <label style="display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:2px solid ${currentMode === 'check' ? '#2b8be0' : '#e0dacb'};border-radius:10px;cursor:pointer;">
            <input type="radio" name="chk-link-mode" value="check" ${currentMode === 'check' ? 'checked' : ''} style="margin-top:3px;">
            <div>
              <strong>☑️ 체크표 (제출 여부)</strong>
              <div class="asg-hint" style="margin:2px 0 0;">과제를 제출한 학생에게 자동으로 ✓ 체크 표시합니다.</div>
            </div>
          </label>
          <label style="display:flex;align-items:flex-start;gap:10px;padding:10px 12px;border:2px solid ${currentMode === 'score' ? '#2b8be0' : '#e0dacb'};border-radius:10px;cursor:pointer;">
            <input type="radio" name="chk-link-mode" value="score" ${currentMode === 'score' ? 'checked' : ''} style="margin-top:3px;">
            <div>
              <strong>💯 점수 (채점 점수 자동 입력)</strong>
              <div class="asg-hint" style="margin:2px 0 0;">문항별 채점/퀴즈 채점 총점을 체크표 점수 열에 숫자로 자동 입력합니다.</div>
            </div>
          </label>
        </div>
        <label class="field-label">
          <span>반영 날짜</span>
          <input type="date" id="chk-link-date" value="${today}">
        </label>
      </div>
      <div class="dialog-footer">
        <button type="button" class="btn-ghost" data-cancel>취소</button>
        <button type="button" class="btn-yellow" id="btn-apply-chk-link">체크표에 반영하기</button>
      </div>
    </div>
  `;

  modalRoot.appendChild(backdrop);
  backdrop.querySelector('.dialog-close').onclick = close;
  backdrop.querySelector('[data-cancel]').onclick = close;
  backdrop.onclick = (e) => { if (e.target === backdrop) close(); };

  backdrop.querySelector('#btn-apply-chk-link').onclick = async () => {
    const mode = backdrop.querySelector('input[name="chk-link-mode"]:checked')?.value || 'check';
    const targetDate = backdrop.querySelector('#chk-link-date').value || today;
    let appliedCnt = 0;

    await store.update((s) => {
      const targetAsg = s.assignments.find((x) => x.id === asg.id);
      if (targetAsg) targetAsg.checklistLinkMode = mode;

      const chkId = `chk-asg-${asg.id}`;
      let item = s.checklist.items.find((it) => it.id === chkId);
      if (!item) {
        item = {
          id: chkId,
          title: `[과제] ${asg.title.slice(0, 14)}`,
          type: mode === 'score' ? 'score' : 'check',
          color: mode === 'score' ? '#6b86e8' : '#2b8be0',
          memo: '과제 모듈 자동 연동',
          archived: false,
          order: s.checklist.items.length,
        };
        s.checklist.items.push(item);
      } else {
        // 중간에 연동 유형 변경 (체크 ↔ 점수)
        item.type = mode === 'score' ? 'score' : 'check';
        item.color = mode === 'score' ? '#6b86e8' : '#2b8be0';
      }

      if (!s.checklist.entriesByDate[targetDate]) s.checklist.entriesByDate[targetDate] = {};
      for (const st of students) {
        const sub = subMap[st.id];
        if (!sub) continue;
        if (mode === 'score') {
          const tot = recalcSubmissionTotal(sub);
          s.checklist.entriesByDate[targetDate][`${st.id}::${chkId}`] = tot.count > 0 ? String(tot.total) : '';
          if (tot.count > 0) appliedCnt++;
        } else {
          s.checklist.entriesByDate[targetDate][`${st.id}::${chkId}`] = true;
          appliedCnt++;
        }
      }
    });

    await syncIfConnected();
    showToast({
      title: mode === 'score'
        ? `체크표(${targetDate})에 채점 점수 ${appliedCnt}명을 자동 입력했습니다!`
        : `체크표(${targetDate})에 제출 여부 ${appliedCnt}명을 반영했습니다!`,
      tone: 'plus',
    });
    close();
    if (typeof onUpdated === 'function') onUpdated();
  };
}

/** 선택한 학생들의 과제 결과(합성 워크시트 또는 첨부 이미지)를 만능칠판 전송용 이미지 배열로 변환 */
async function buildStudentWhiteboardItems(asg, targetStudents, subMap, pageIdx = 0) {
  const items = [];
  for (const st of targetStudents) {
    const sub = subMap[st.id];
    if (!sub) continue;
    if (asg.kind === 'worksheet') {
      const off = document.createElement('canvas');
      await renderWorksheetComposite(off, asg.template, sub.worksheetData, pageIdx);
      items.push({
        name: `${st.number}번_${st.name}_${asg.title}_${pageIdx + 1}쪽.png`,
        dataUrl: off.toDataURL('image/png'),
      });
    } else if (Array.isArray(sub.files) && sub.files.length > 0) {
      const imgFiles = sub.files.filter((f) => f.mimeType?.startsWith('image/') && (f.viewUrl || f.thumbnailUrl || f.downloadUrl));
      for (const f of imgFiles) {
        let resolvedUrl = f.viewUrl || f.thumbnailUrl || f.downloadUrl;
        if (String(resolvedUrl).startsWith('fsasset://')) {
          try { resolvedUrl = await resolveFirestoreAssetUrl(resolvedUrl); } catch {}
        }
        items.push({
          name: `${st.number}번_${st.name}_${f.name}`,
          dataUrl: resolvedUrl,
        });
      }
    }
  }
  return items;
}

/** 탭 1: 학생별 제출 현황 및 상세 채점 (다중 페이지 · 만능칠판 다중 전송 · 학생 답지에서 바로 채점영역 지정) */
function renderStudentOverviewTab(bodyEl, asg, students, subMap, rerender) {
  if (!selectedStudentId || !students.some((s) => s.id === selectedStudentId)) {
    selectedStudentId = students.find((s) => Boolean(subMap[s.id]))?.id || students[0]?.id || null;
  }
  const curStudent = students.find((s) => s.id === selectedStudentId) || null;
  const curSub = curStudent ? subMap[curStudent.id] || null : null;
  const pages = asg.kind === 'worksheet' ? getTemplatePages(asg.template) : [];
  if (viewerPageIndex >= pages.length) viewerPageIndex = 0;

  bodyEl.innerHTML = `
    <div class="asg-split-layout">
      <aside class="asg-student-list">
        <div class="asg-sl-head">
          <span>학생 명단 (${students.length}명)</span>
          <div style="display:flex;gap:4px;">
            <button type="button" class="asg-mini-btn" id="btn-wb-sel-all" title="제출 학생 전체 선택">전체</button>
            <button type="button" class="asg-mini-btn" id="btn-copy-unsub">미제출</button>
          </div>
        </div>
        ${wbSendSelectedIds.size > 0 ? `
          <div style="padding:6px 8px;background:#eef5ff;border-bottom:1px solid #d5e4ff;display:flex;align-items:center;justify-content:space-between;gap:4px;">
            <span style="font-size:11px;font-weight:800;color:#1b62ba;">${wbSendSelectedIds.size}명 선택</span>
            <div style="display:flex;gap:4px;">
              <button type="button" class="asg-mini-btn" id="btn-wb-send-multi" style="background:#2b8be0;color:#fff;border-color:#2b8be0;">🖍️ 칠판으로</button>
              <button type="button" class="asg-mini-btn" id="btn-wb-sel-clear">해제</button>
            </div>
          </div>
        ` : ''}
        <div class="asg-sl-items">
          ${students.map((st) => {
            const sub = subMap[st.id];
            const stCls = !sub ? 'is-none' : sub.status === 'graded' ? 'is-graded' : sub.status === 'redo' ? 'is-redo' : 'is-sub';
            const stTxt = !sub ? '미제출' : sub.status === 'graded' ? '채점완료' : sub.status === 'redo' ? '다시제출' : '제출됨';
            const tot = sub ? recalcSubmissionTotal(sub) : null;
            const checked = wbSendSelectedIds.has(st.id);
            const isRemovedFromRoster = st._rosterStatus && st._rosterStatus !== 'active';
            const removedBadge = st._rosterStatus === 'trashed' ? '휴지통' : st._rosterStatus === 'deleted' ? '명단삭제' : '';
            return `
              <div class="asg-sl-item ${selectedStudentId === st.id ? 'is-active' : ''}" data-pick-st="${st.id}" role="button" tabindex="0">
                ${sub ? `<input type="checkbox" data-wb-chk="${st.id}" ${checked ? 'checked' : ''} title="만능칠판 일괄 불러오기 선택" style="margin:0 2px 0 0;accent-color:#2b8be0;">` : ''}
                <span class="asg-sl-num">${st.number}</span>
                <span class="asg-sl-name">${escapeHtml(st.name)}${isRemovedFromRoster ? ` <small style="color:#b4233c;font-weight:800;">(${removedBadge})</small>` : ''}</span>
                ${tot && tot.count > 0 ? `<span class="asg-sl-score">${tot.total}/${tot.max}</span>` : ''}
                <span class="asg-sl-badge ${stCls}">${stTxt}</span>
                ${isRemovedFromRoster ? `<button type="button" class="asg-mini-btn is-danger" data-remove-asg-st="${st.id}" title="이 과제 배당에서 수동 삭제" style="padding:1px 5px;min-height:20px;font-size:11px;">&times;</button>` : ''}
              </div>
            `;
          }).join('')}
        </div>
      </aside>

      <section class="asg-viewer-pane">
        ${!curStudent ? `<div class="asg-empty"><p>학생을 선택하세요.</p></div>` : !curSub ? `
          <div class="asg-empty">
            <h3>${curStudent.number}번 ${escapeHtml(curStudent.name)}${curStudent._rosterStatus && curStudent._rosterStatus !== 'active' ? ` <small style="color:#b4233c;">(${curStudent._rosterStatus === 'trashed' ? '휴지통' : '명단 삭제됨'})</small>` : ''}</h3>
            <p>아직 과제를 제출하지 않았습니다.</p>
            ${curStudent._rosterStatus && curStudent._rosterStatus !== 'active' ? `
              <button type="button" class="asg-btn is-outline is-sm" id="btn-manual-unassign-st" style="margin-top:8px;color:#b4233c;border-color:#eb99a8;">🗑 이 과제 배당에서 수동 삭제</button>
            ` : ''}
          </div>
        ` : `
          <div class="asg-viewer-head">
            <div>
              <h3>${curStudent.number}번 ${escapeHtml(curStudent.name)}${curStudent._rosterStatus && curStudent._rosterStatus !== 'active' ? ` <small style="color:#b4233c;">(${curStudent._rosterStatus === 'trashed' ? '휴지통' : '명단 삭제됨'})</small>` : ''}</h3>
              <span class="asg-hint">제출 시각: ${new Date(curSub.submittedAt || Date.now()).toLocaleString('ko-KR')}</span>
            </div>
            <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;">
              ${curStudent._rosterStatus && curStudent._rosterStatus !== 'active' ? `
                <button type="button" class="asg-btn is-outline is-sm" id="btn-manual-unassign-st" style="color:#b4233c;border-color:#eb99a8;">🗑 배당 수동 삭제</button>
              ` : ''}
              ${asg.kind === 'worksheet' ? `
                <button type="button" class="asg-btn is-outline is-sm" id="btn-region-from-student">✂️ 이 답지에서 채점영역 지정</button>
                <button type="button" class="asg-btn is-outline is-sm" id="btn-send-one-wb">🖍️ 만능칠판으로</button>
                <button type="button" class="asg-btn is-outline is-sm" id="btn-dl-composite">💾 다운로드</button>
              ` : (Array.isArray(curSub.files) && curSub.files.some((f) => f.mimeType?.startsWith('image/')) ? `
                <button type="button" class="asg-btn is-outline is-sm" id="btn-send-one-wb">🖍️ 사진 칠판으로</button>
              ` : '')}
              <button type="button" class="asg-btn is-primary is-sm" id="btn-give-one-reward" ${curSub.rewardGiven || curStudent._rosterStatus !== 'active' ? 'disabled' : ''}>
                ${curSub.rewardGiven ? '✓ 으쓱 지급완료' : curStudent._rosterStatus !== 'active' ? '명단 제외 학생' : `★ 으쓱 +${Math.max(1, Number(asg.rewardPoints) || 1)}점 주기`}
              </button>
            </div>
          </div>

          <div class="asg-viewer-content">
            ${asg.kind === 'worksheet' ? `
              ${pages.length > 1 ? `
                <div style="display:flex;align-items:center;justify-content:center;gap:10px;margin-bottom:8px;">
                  <button type="button" class="asg-mini-btn" id="btn-vpage-prev" ${viewerPageIndex <= 0 ? 'disabled' : ''}>◀ 이전 쪽</button>
                  <strong style="font-size:13px;">${viewerPageIndex + 1} / ${pages.length}쪽</strong>
                  <button type="button" class="asg-mini-btn" id="btn-vpage-next" ${viewerPageIndex >= pages.length - 1 ? 'disabled' : ''}>다음 쪽 ▶</button>
                </div>
              ` : ''}
              <div class="asg-composite-box">
                <canvas id="asg-composite-canvas" class="asg-composite-canvas"></canvas>
              </div>
            ` : ''}

            ${curSub.text ? `
              <div class="asg-text-box">
                <h4>작성 내용</h4>
                <p>${escapeHtml(curSub.text).replace(/\n/g, '<br>')}</p>
              </div>
            ` : ''}

            ${curSub.link ? `
              <div class="asg-text-box">
                <h4>제출 링크</h4>
                <a href="${escapeAttr(curSub.link)}" target="_blank" rel="noopener noreferrer">${escapeHtml(curSub.link)}</a>
              </div>
            ` : ''}

            ${Array.isArray(curSub.files) && curSub.files.length > 0 ? `
              <div class="asg-files-box">
                <h4>첨부 사진 · 파일 (${curSub.files.length}개)</h4>
                <div class="asg-files-grid">
                  ${curSub.files.map((f) => `
                    <div class="asg-file-card">
                      ${f.mimeType?.startsWith('image/') ? `<img src="${escapeAttr(f.thumbnailUrl || f.viewUrl)}" alt="${escapeAttr(f.name)}">` : `<div class="asg-file-icon">📄</div>`}
                      <span class="asg-file-name" title="${escapeAttr(f.name)}">${escapeHtml(f.name)}</span>
                      <div class="asg-file-links">
                        <a href="${escapeAttr(f.viewUrl)}" data-fs-open="${escapeAttr(f.viewUrl)}" target="_blank" rel="noopener noreferrer">열람</a>
                        <a href="${escapeAttr(f.downloadUrl || f.viewUrl)}" data-fs-dl="${escapeAttr(f.downloadUrl || f.viewUrl)}" data-fs-name="${escapeAttr(f.name)}" download="${escapeAttr(f.name)}" target="_blank" rel="noopener noreferrer">다운로드</a>
                      </div>
                    </div>
                  `).join('')}
                </div>
              </div>
            ` : ''}

            ${asg.kind === 'quiz' && Array.isArray(asg.quiz?.questions) ? `
              <div class="asg-quiz-review-list">
                <h4>퀴즈 답안 (총 ${recalcSubmissionTotal(curSub).total} / ${recalcSubmissionTotal(curSub).max}점)</h4>
                ${asg.quiz.questions.map((q, i) => {
                  const ans = curSub.quizAnswers?.[q.id] ?? '(미응답)';
                  const gr = curSub.questionGrades?.[q.id];
                  const cls = gr?.status === 'correct' ? 'is-ok' : gr?.status === 'partial' ? 'is-part' : 'is-bad';
                  return `
                    <div class="asg-qr-row ${cls}">
                      <span class="asg-qr-num">${i + 1}번</span>
                      <div class="asg-qr-body">
                        <strong>${escapeHtml(q.prompt)}</strong>
                        <div>학생 답: <em>${escapeHtml(String(ans))}</em> · 정답: <b>${escapeHtml(q.answer)}</b></div>
                      </div>
                      <span class="asg-qr-score">${gr?.score ?? 0}/${q.points}점</span>
                    </div>
                  `;
                }).join('')}
              </div>
            ` : ''}
          </div>

          <div class="asg-feedback-bar">
            <input type="text" id="asg-st-feedback" value="${escapeAttr(curSub.feedback || '')}" placeholder="이 학생에게 남길 피드백 코멘트를 입력하세요...">
            <select id="asg-st-status">
              <option value="graded" ${curSub.status === 'graded' ? 'selected' : ''}>채점완료</option>
              <option value="submitted" ${curSub.status === 'submitted' ? 'selected' : ''}>제출됨</option>
              <option value="redo" ${curSub.status === 'redo' ? 'selected' : ''}>다시제출 요청</option>
            </select>
            <button type="button" class="asg-btn is-primary is-sm" id="btn-save-st-fb">피드백 저장</button>
          </div>
        `}
      </section>
    </div>
  `;

  bodyEl.querySelector('#btn-copy-unsub').onclick = async () => {
    const unsub = students.filter((s) => !subMap[s.id]).map((s) => `${s.number}번 ${s.name}`);
    const text = unsub.length === 0 ? '모든 학생이 제출했습니다!' : `[${asg.title} 미제출자 (${unsub.length}명)]\n${unsub.join(', ')}`;
    try {
      await navigator.clipboard.writeText(text);
      showToast({ title: `미제출자 ${unsub.length}명 명단을 복사했습니다.`, tone: 'plus' });
    } catch {
      prompt('미제출자 명단:', text);
    }
  };

  const wbSelAll = bodyEl.querySelector('#btn-wb-sel-all');
  if (wbSelAll) {
    wbSelAll.onclick = () => {
      const subStudents = students.filter((s) => Boolean(subMap[s.id]));
      const allSel = subStudents.length > 0 && subStudents.every((s) => wbSendSelectedIds.has(s.id));
      if (allSel) wbSendSelectedIds.clear();
      else subStudents.forEach((s) => wbSendSelectedIds.add(s.id));
      renderStudentOverviewTab(bodyEl, asg, students, subMap, rerender);
    };
  }
  const wbSelClear = bodyEl.querySelector('#btn-wb-sel-clear');
  if (wbSelClear) {
    wbSelClear.onclick = () => {
      wbSendSelectedIds.clear();
      renderStudentOverviewTab(bodyEl, asg, students, subMap, rerender);
    };
  }
  const wbSendMulti = bodyEl.querySelector('#btn-wb-send-multi');
  if (wbSendMulti) {
    wbSendMulti.onclick = async () => {
      const targets = students.filter((s) => wbSendSelectedIds.has(s.id) && subMap[s.id]);
      if (targets.length === 0) return;
      showToast({ title: `${targets.length}명 과제를 만능칠판으로 불러오는 중...` });
      const imgs = await buildStudentWhiteboardItems(asg, targets, subMap, viewerPageIndex);
      if (imgs.length === 0) {
        showToast({ title: '만능칠판으로 보낼 이미지/워크시트가 없습니다.', tone: 'minus' });
        return;
      }
      sendImagesToWhiteboard(imgs);
      wbSendSelectedIds.clear();
    };
  }

  bodyEl.querySelectorAll('[data-wb-chk]').forEach((chk) => {
    chk.onclick = (e) => e.stopPropagation();
    chk.onchange = () => {
      if (chk.checked) wbSendSelectedIds.add(chk.dataset.wbChk);
      else wbSendSelectedIds.delete(chk.dataset.wbChk);
      renderStudentOverviewTab(bodyEl, asg, students, subMap, rerender);
    };
  });

  bodyEl.querySelectorAll('[data-remove-asg-st]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const targetSt = students.find((s) => s.id === btn.dataset.removeAsgSt);
      if (targetSt) {
        manualRemoveStudentFromAssignment(asg.id, targetSt, rerender);
      }
    };
  });

  const manualUnassignBtn = bodyEl.querySelector('#btn-manual-unassign-st');
  if (manualUnassignBtn && curStudent) {
    manualUnassignBtn.onclick = () => {
      manualRemoveStudentFromAssignment(asg.id, curStudent, rerender);
    };
  }

  bodyEl.querySelectorAll('[data-pick-st]').forEach((b) => {
    b.onclick = (e) => {
      if (e.target.closest('input[type="checkbox"], button')) return;
      selectedStudentId = b.dataset.pickSt;
      renderStudentOverviewTab(bodyEl, asg, students, subMap, rerender);
    };
  });

  if (curStudent && curSub) {
    bodyEl.querySelectorAll('[data-fs-open]').forEach((aEl) => {
      const rawUrl = aEl.dataset.fsOpen || '';
      if (rawUrl.startsWith('fsasset://')) {
        aEl.onclick = async (ev) => {
          ev.preventDefault();
          try {
            const url = await resolveFirestoreAssetUrl(rawUrl);
            window.open(url, '_blank', 'noopener');
          } catch (err) {
            showToast({ title: '파일 열람 실패', detail: err.message, tone: 'minus' });
          }
        };
      }
    });
    bodyEl.querySelectorAll('[data-fs-dl]').forEach((aEl) => {
      const rawUrl = aEl.dataset.fsDl || '';
      if (rawUrl.startsWith('fsasset://')) {
        aEl.onclick = async (ev) => {
          ev.preventDefault();
          try {
            const url = await resolveFirestoreAssetUrl(rawUrl);
            const tmp = document.createElement('a');
            tmp.href = url;
            tmp.download = aEl.dataset.fsName || 'attachment';
            tmp.click();
          } catch (err) {
            showToast({ title: '다운로드 실패', detail: err.message, tone: 'minus' });
          }
        };
      }
    });
    if (asg.kind === 'worksheet') {
      const cvs = bodyEl.querySelector('#asg-composite-canvas');
      if (cvs) renderWorksheetComposite(cvs, asg.template, curSub.worksheetData, viewerPageIndex);
      const prevBtn = bodyEl.querySelector('#btn-vpage-prev');
      const nextBtn = bodyEl.querySelector('#btn-vpage-next');
      if (prevBtn) prevBtn.onclick = () => { viewerPageIndex = Math.max(0, viewerPageIndex - 1); renderStudentOverviewTab(bodyEl, asg, students, subMap, rerender); };
      if (nextBtn) nextBtn.onclick = () => { viewerPageIndex = Math.min(pages.length - 1, viewerPageIndex + 1); renderStudentOverviewTab(bodyEl, asg, students, subMap, rerender); };

      const dlBtn = bodyEl.querySelector('#btn-dl-composite');
      if (dlBtn && cvs) {
        dlBtn.onclick = () => {
          const a = document.createElement('a');
          a.href = cvs.toDataURL('image/png');
          a.download = `${asg.title}_${curStudent.number}_${curStudent.name}_${viewerPageIndex + 1}쪽.png`;
          a.click();
        };
      }

      const regFromStBtn = bodyEl.querySelector('#btn-region-from-student');
      if (regFromStBtn) {
        regFromStBtn.onclick = () => {
          detailTab = 'byQuestion';
          editingRegions = true;
          regionRefStudentId = curStudent.id;
          regionPageIndex = viewerPageIndex;
          rerender();
        };
      }
    }

    const sendOneWb = bodyEl.querySelector('#btn-send-one-wb');
    if (sendOneWb) {
      sendOneWb.onclick = async () => {
        const imgs = await buildStudentWhiteboardItems(asg, [curStudent], subMap, viewerPageIndex);
        if (imgs.length === 0) {
          showToast({ title: '만능칠판으로 보낼 이미지가 없습니다.', tone: 'minus' });
          return;
        }
        sendImagesToWhiteboard(imgs);
      };
    }

    const saveFb = bodyEl.querySelector('#btn-save-st-fb');
    if (saveFb) {
      saveFb.onclick = async () => {
        const fb = bodyEl.querySelector('#asg-st-feedback').value.trim();
        const st = bodyEl.querySelector('#asg-st-status').value;
        await store.update((s) => {
          if (s.submissions[asg.id]?.[curStudent.id]) {
            s.submissions[asg.id][curStudent.id].feedback = fb;
            s.submissions[asg.id][curStudent.id].status = st;
          }
        });
        await pushSubmissionToCloud(asg.id, curStudent.id, store.getState().submissions[asg.id][curStudent.id]);
        showToast({ title: `${curStudent.name} 학생 피드백을 저장했습니다.`, tone: 'plus' });
        rerender();
      };
    }

    const rewardBtn = bodyEl.querySelector('#btn-give-one-reward');
    if (rewardBtn) {
      rewardBtn.onclick = async () => {
        const pts = Math.max(1, Number(asg.rewardPoints) || 1);
        const outcome = await applyStudentScoreBatch({
          studentIds: [curStudent.id],
          delta: pts,
          reason: `과제 완료: ${asg.title}`,
        });
        await store.update((s) => {
          if (s.submissions[asg.id]?.[curStudent.id]) s.submissions[asg.id][curStudent.id].rewardGiven = true;
        });
        await pushSubmissionToCloud(asg.id, curStudent.id, store.getState().submissions[asg.id][curStudent.id]);
        await syncIfConnected();
        presentOutcome(outcome);
        rerender();
      };
    }
  }
}

/**
 * 공통 영역 박스 인터랙티브 오버레이 (드래그 이동 · 우하단 모서리 리사이즈 · 새 영역 드래그 생성 · 배점/이름 수정 · 삭제)
 */
function mountRegionOverlayEditor(overlay, asg, pageIdx, getDefaultMaxScore, onChanged) {
  const renderBoxes = () => {
    const latestAsg = (store.getState().assignments || []).find((x) => x.id === asg.id) || asg;
    const regions = Array.isArray(latestAsg.regions) ? latestAsg.regions : [];
    overlay.innerHTML = regions
      .map((r, idx) => ({ r, idx }))
      .filter(({ r }) => (r.pageIndex ?? 0) === pageIdx)
      .map(({ r, idx }) => `
        <div class="asg-region-box" data-reg-idx="${idx}" style="left:${r.x * 100}%;top:${r.y * 100}%;width:${r.w * 100}%;height:${r.h * 100}%;cursor:move;">
          <span>${escapeHtml(r.label)} (${r.maxScore}점)</span>
          <div style="display:flex;gap:3px;align-items:center;">
            <button type="button" data-edit-reg="${idx}" title="문항명/배점 수정" style="background:#2b8be0;">✎</button>
            <button type="button" data-del-reg="${idx}" title="영역 삭제">&times;</button>
          </div>
          <div class="asg-reg-resize-handle" data-resize-reg="${idx}" title="드래그해 영역 크기 수정" style="position:absolute;right:-5px;bottom:-5px;width:14px;height:14px;border-radius:3px;background:#e53935;border:2px solid #fff;cursor:nwse-resize;"></div>
        </div>
      `).join('');

    overlay.querySelectorAll('[data-del-reg]').forEach((b) => {
      b.onclick = async (ev) => {
        ev.stopPropagation();
        await store.update((s) => {
          const target = s.assignments.find((x) => x.id === asg.id);
          if (target?.regions) target.regions.splice(Number(b.dataset.delReg), 1);
        });
        await syncIfConnected();
        renderBoxes();
        if (typeof onChanged === 'function') onChanged();
      };
    });

    overlay.querySelectorAll('[data-edit-reg]').forEach((b) => {
      b.onclick = async (ev) => {
        ev.stopPropagation();
        const idx = Number(b.dataset.editReg);
        const target = (store.getState().assignments || []).find((x) => x.id === asg.id);
        const reg = target?.regions?.[idx];
        if (!reg) return;
        const newLabel = prompt('문항 이름을 입력하세요:', reg.label);
        if (newLabel === null) return;
        const newScoreStr = prompt('배점을 입력하세요:', String(reg.maxScore));
        if (newScoreStr === null) return;
        const newScore = Math.max(1, Number(newScoreStr) || reg.maxScore);
        await store.update((s) => {
          const t = s.assignments.find((x) => x.id === asg.id);
          if (t?.regions?.[idx]) {
            t.regions[idx].label = newLabel.trim() || reg.label;
            t.regions[idx].maxScore = newScore;
          }
        });
        await syncIfConnected();
        renderBoxes();
        if (typeof onChanged === 'function') onChanged();
      };
    });
  };

  renderBoxes();

  let mode = null; // 'create' | 'move' | 'resize'
  let editIdx = -1;
  let startPt = null;
  let origBox = null;
  let draftEl = null;

  overlay.onpointerdown = (ev) => {
    if (ev.target.closest('button')) return;
    const rect = overlay.getBoundingClientRect();
    const px = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const py = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    const latestAsg = (store.getState().assignments || []).find((x) => x.id === asg.id) || asg;

    const resizeHandle = ev.target.closest('[data-resize-reg]');
    if (resizeHandle) {
      mode = 'resize';
      editIdx = Number(resizeHandle.dataset.resizeReg);
      origBox = { ...latestAsg.regions[editIdx] };
      startPt = { x: px, y: py };
      overlay.setPointerCapture(ev.pointerId);
      return;
    }

    const boxEl = ev.target.closest('[data-reg-idx]');
    if (boxEl) {
      mode = 'move';
      editIdx = Number(boxEl.dataset.regIdx);
      origBox = { ...latestAsg.regions[editIdx] };
      startPt = { x: px, y: py };
      overlay.setPointerCapture(ev.pointerId);
      return;
    }

    mode = 'create';
    startPt = { x: px, y: py };
    draftEl = document.createElement('div');
    draftEl.className = 'asg-region-box is-draft';
    overlay.appendChild(draftEl);
    overlay.setPointerCapture(ev.pointerId);
  };

  overlay.onpointermove = (ev) => {
    if (!mode || !startPt) return;
    const rect = overlay.getBoundingClientRect();
    const cx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const cy = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));

    if (mode === 'create' && draftEl) {
      const x = Math.min(startPt.x, cx);
      const y = Math.min(startPt.y, cy);
      draftEl.style.left = `${x * 100}%`;
      draftEl.style.top = `${y * 100}%`;
      draftEl.style.width = `${Math.abs(cx - startPt.x) * 100}%`;
      draftEl.style.height = `${Math.abs(cy - startPt.y) * 100}%`;
    } else if (mode === 'move' && origBox) {
      const dx = cx - startPt.x;
      const dy = cy - startPt.y;
      const nx = Math.max(0, Math.min(1 - origBox.w, origBox.x + dx));
      const ny = Math.max(0, Math.min(1 - origBox.h, origBox.y + dy));
      const el = overlay.querySelector(`[data-reg-idx="${editIdx}"]`);
      if (el) {
        el.style.left = `${nx * 100}%`;
        el.style.top = `${ny * 100}%`;
      }
    } else if (mode === 'resize' && origBox) {
      const nw = Math.max(0.04, Math.min(1 - origBox.x, origBox.w + (cx - startPt.x)));
      const nh = Math.max(0.04, Math.min(1 - origBox.y, origBox.h + (cy - startPt.y)));
      const el = overlay.querySelector(`[data-reg-idx="${editIdx}"]`);
      if (el) {
        el.style.width = `${nw * 100}%`;
        el.style.height = `${nh * 100}%`;
      }
    }
  };

  overlay.onpointerup = async (ev) => {
    if (!mode || !startPt) return;
    const rect = overlay.getBoundingClientRect();
    const cx = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
    const cy = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
    const curMode = mode;
    mode = null;

    if (curMode === 'create') {
      const x = Math.min(startPt.x, cx);
      const y = Math.min(startPt.y, cy);
      const w = Math.abs(cx - startPt.x);
      const h = Math.abs(cy - startPt.y);
      if (draftEl) draftEl.remove();
      draftEl = null;
      startPt = null;
      if (w < 0.03 || h < 0.03) return;
      const maxScore = Math.max(1, Number(typeof getDefaultMaxScore === 'function' ? getDefaultMaxScore() : 10) || 10);
      await store.update((s) => {
        const target = s.assignments.find((x) => x.id === asg.id);
        if (!target) return;
        if (!Array.isArray(target.regions)) target.regions = [];
        const num = target.regions.length + 1;
        target.regions.push({
          id: uid('reg'),
          label: `${num}번 문항`,
          maxScore,
          pageIndex: pageIdx,
          x: Number(x.toFixed(4)),
          y: Number(y.toFixed(4)),
          w: Number(w.toFixed(4)),
          h: Number(h.toFixed(4)),
        });
      });
      await syncIfConnected();
      renderBoxes();
      if (typeof onChanged === 'function') onChanged();
    } else if (curMode === 'move' && origBox) {
      const nx = Math.max(0, Math.min(1 - origBox.w, origBox.x + (cx - startPt.x)));
      const ny = Math.max(0, Math.min(1 - origBox.h, origBox.y + (cy - startPt.y)));
      startPt = null;
      await store.update((s) => {
        const target = s.assignments.find((x) => x.id === asg.id);
        if (target?.regions?.[editIdx]) {
          target.regions[editIdx].x = Number(nx.toFixed(4));
          target.regions[editIdx].y = Number(ny.toFixed(4));
        }
      });
      await syncIfConnected();
      renderBoxes();
      if (typeof onChanged === 'function') onChanged();
    } else if (curMode === 'resize' && origBox) {
      const nw = Math.max(0.04, Math.min(1 - origBox.x, origBox.w + (cx - startPt.x)));
      const nh = Math.max(0.04, Math.min(1 - origBox.y, origBox.h + (cy - startPt.y)));
      startPt = null;
      await store.update((s) => {
        const target = s.assignments.find((x) => x.id === asg.id);
        if (target?.regions?.[editIdx]) {
          target.regions[editIdx].w = Number(nw.toFixed(4));
          target.regions[editIdx].h = Number(nh.toFixed(4));
        }
      });
      await syncIfConnected();
      renderBoxes();
      if (typeof onChanged === 'function') onChanged();
    }
  };
}

/** 문항별 채점에서 학생 클릭 시 전체 시험지 크게 보기 + 그 안에서 바로 채점영역 수정 모달 */
function openFullSheetModal(asg, student, sub, activeItem, onUpdated) {
  const modalRoot = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const pages = getTemplatePages(asg.template);
  let curPage = activeItem?.pageIndex ?? 0;
  let dirty = false;

  const close = () => {
    backdrop.remove();
    if (dirty && typeof onUpdated === 'function') onUpdated();
  };

  const renderInner = () => {
    backdrop.innerHTML = `
      <div class="dialog-card" style="width:min(96vw,1060px);max-height:92vh;display:flex;flex-direction:column;">
        <div class="dialog-header">
          <h2>🔍 ${student.number}번 ${escapeHtml(student.name)} — 전체 시험지 보기 (채점영역 수정 가능)</h2>
          <button type="button" class="dialog-close">&times;</button>
        </div>
        <div class="dialog-body" style="overflow-y:auto;padding:12px 16px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;margin-bottom:8px;">
            <span class="asg-hint" style="margin:0;">박스를 <strong>드래그해 이동</strong>하거나 <strong>우하단 빨간 핸들로 크기 수정</strong>, 빈 곳을 드래그해 새 채점영역을 바로 추가할 수 있습니다.</span>
            <div style="display:flex;gap:6px;align-items:center;">
              ${pages.length > 1 ? `
                <button type="button" class="asg-mini-btn" id="fs-prev-p" ${curPage <= 0 ? 'disabled' : ''}>◀</button>
                <strong style="font-size:12px;">${curPage + 1}/${pages.length}쪽</strong>
                <button type="button" class="asg-mini-btn" id="fs-next-p" ${curPage >= pages.length - 1 ? 'disabled' : ''}>▶</button>
              ` : ''}
              <button type="button" class="asg-btn is-outline is-sm" id="fs-send-wb">🖍️ 이 시험지 칠판으로</button>
            </div>
          </div>
          <div class="asg-region-stage" style="max-width:100%;">
            <canvas id="fs-sheet-canvas"></canvas>
            <div class="asg-region-overlay" id="fs-sheet-overlay"></div>
          </div>
        </div>
        <div class="dialog-footer">
          <button type="button" class="btn-yellow" data-close>확인 및 채점화면 돌아가기</button>
        </div>
      </div>
    `;

    backdrop.querySelector('.dialog-close').onclick = close;
    backdrop.querySelector('[data-close]').onclick = () => {
      playSound('confirm');
      close();
    };
    backdrop.onclick = (e) => { if (e.target === backdrop) close(); };

    const cvs = backdrop.querySelector('#fs-sheet-canvas');
    renderWorksheetComposite(cvs, asg.template, sub?.worksheetData, curPage);
    const overlay = backdrop.querySelector('#fs-sheet-overlay');
    mountRegionOverlayEditor(overlay, asg, curPage, () => 10, () => { dirty = true; });

    const prevB = backdrop.querySelector('#fs-prev-p');
    const nextB = backdrop.querySelector('#fs-next-p');
    if (prevB) prevB.onclick = () => { curPage = Math.max(0, curPage - 1); renderInner(); };
    if (nextB) nextB.onclick = () => { curPage = Math.min(pages.length - 1, curPage + 1); renderInner(); };

    backdrop.querySelector('#fs-send-wb').onclick = () => {
      sendImagesToWhiteboard([{
        name: `${student.number}번_${student.name}_${asg.title}_${curPage + 1}쪽.png`,
        dataUrl: cvs.toDataURL('image/png'),
      }]);
      close();
    };
  };

  modalRoot.appendChild(backdrop);
  renderInner();
}

/**
 * 탭 2: 문항별 영역 크롭 일괄 채점 (학생 답지 위 바로 영역 지정/수정 · 전체 시험지 크게 보기 · 선택 답안 만능칠판 전송)
 */
function renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender) {
  const isWorksheet = asg.kind === 'worksheet';
  const items = isWorksheet
    ? (Array.isArray(asg.regions) ? asg.regions : [])
    : (Array.isArray(asg.quiz?.questions) ? asg.quiz.questions.map((q) => ({ id: q.id, label: `${q.number}번`, maxScore: q.points, prompt: q.prompt, answer: q.answer })) : []);

  if (isWorksheet && items.length === 0) {
    editingRegions = true;
  }
  if (!activeQuestionId || !items.some((it) => it.id === activeQuestionId)) {
    activeQuestionId = items[0]?.id || null;
  }

  const submittedStudents = students.filter((s) => Boolean(subMap[s.id]));
  const pages = isWorksheet ? getTemplatePages(asg.template) : [];
  if (regionPageIndex >= pages.length) regionPageIndex = 0;

  // 참고 학생 답지: 지정된 학생이 없으면 첫 제출 학생 자동 선택(학생 답지 위에서 바로 영역 지정 편리)
  if (regionRefStudentId && !subMap[regionRefStudentId]) regionRefStudentId = '';

  const visibleStudents = submittedStudents.filter((s) => {
    if (!onlyUngraded || !activeQuestionId) return true;
    return !subMap[s.id]?.questionGrades?.[activeQuestionId];
  });
  const activeItem = items.find((it) => it.id === activeQuestionId) || null;

  bodyEl.innerHTML = `
    <div class="asg-qgrade-wrap">
      <div class="asg-qgrade-top">
        <div class="asg-q-pills">
          ${items.map((it) => `
            <button type="button" class="asg-chip ${activeQuestionId === it.id && !editingRegions ? 'is-active' : ''}" data-q-pick="${it.id}">
              ${escapeHtml(it.label)} (${it.maxScore}점)${pages.length > 1 ? ` · ${(it.pageIndex ?? 0) + 1}쪽` : ''}
            </button>
          `).join('')}
          ${isWorksheet ? `
            <button type="button" class="asg-btn is-outline is-sm" id="btn-toggle-region-edit">
              ${editingRegions ? '✓ 영역 지정 완료 (채점하기)' : '✂️ 문항 영역 지정/수정'}
            </button>
          ` : ''}
        </div>
        ${!editingRegions && activeItem ? `
          <div class="asg-q-toggles">
            <label><input type="checkbox" id="chk-anon-grade" ${anonymousGrading ? 'checked' : ''}> 익명 채점</label>
            <label><input type="checkbox" id="chk-only-ungraded" ${onlyUngraded ? 'checked' : ''}> 미채점만</label>
          </div>
        ` : ''}
      </div>

      ${editingRegions && isWorksheet ? `
        <div class="asg-region-editor">
          <div class="asg-region-bar" style="flex-wrap:wrap;gap:8px;">
            <span>드래그로 새 영역 생성 · 기존 박스 이동/우하단 리사이즈 · ✎ 배점수정</span>
            <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap;">
              <label style="font-size:12px;font-weight:700;">참고 답지:
                <select id="reg-ref-student" style="padding:3px 6px;border-radius:6px;border:1px solid #d5cfc0;">
                  <option value="">빈 배경지</option>
                  ${submittedStudents.map((st) => `<option value="${st.id}" ${regionRefStudentId === st.id ? 'selected' : ''}>${st.number}번 ${escapeHtml(st.name)} 답지</option>`).join('')}
                </select>
              </label>
              ${pages.length > 1 ? `
                <div style="display:flex;align-items:center;gap:4px;">
                  <button type="button" class="asg-mini-btn" id="reg-page-prev" ${regionPageIndex <= 0 ? 'disabled' : ''}>◀</button>
                  <strong style="font-size:12px;">${regionPageIndex + 1}/${pages.length}쪽</strong>
                  <button type="button" class="asg-mini-btn" id="reg-page-next" ${regionPageIndex >= pages.length - 1 ? 'disabled' : ''}>▶</button>
                </div>
              ` : ''}
              <label style="font-size:12px;font-weight:700;">배점: <input type="number" id="reg-max-score" min="1" max="100" value="10" style="width:56px;"></label>
            </div>
          </div>
          <div class="asg-region-stage" id="asg-region-stage">
            <canvas id="asg-region-canvas"></canvas>
            <div class="asg-region-overlay" id="asg-region-overlay"></div>
          </div>
        </div>
      ` : !activeItem ? `
        <div class="asg-empty"><p>채점할 문항이 없습니다.</p></div>
      ` : `
        <div class="asg-batch-bar">
          <div class="asg-batch-left">
            <button type="button" class="asg-mini-btn" id="btn-sel-all-q">전체 선택</button>
            <button type="button" class="asg-mini-btn" id="btn-sel-none-q">선택 해제</button>
            <span class="asg-batch-cnt"><strong>${selectedGradeStudentIds.size}명</strong> 선택됨</span>
            ${isWorksheet ? `<button type="button" class="asg-mini-btn" id="btn-send-crops-wb" style="background:#eef5ff;color:#1b62ba;border-color:#9fc5f8;">🖍️ 선택 답안 칠판으로</button>` : ''}
          </div>
          <div class="asg-batch-actions">
            <button type="button" class="asg-grade-btn is-correct" id="btn-mark-correct">○ 정답 (${activeItem.maxScore}점)</button>
            <button type="button" class="asg-grade-btn is-wrong" id="btn-mark-wrong">× 오답 (0점)</button>
            <div class="asg-partial-group">
              <input type="number" id="inp-partial-score" min="0" max="${activeItem.maxScore}" step="0.5" value="${Math.round(activeItem.maxScore / 2)}" aria-label="부분점수">
              <button type="button" class="asg-grade-btn is-partial" id="btn-mark-partial">△ 부분점수</button>
            </div>
            <input type="text" id="inp-batch-fb" class="asg-batch-fb" placeholder="선택 학생 문항 피드백 입력...">
            <button type="button" class="asg-btn is-primary is-sm" id="btn-apply-batch-fb">피드백 적용</button>
          </div>
        </div>

        <div class="asg-crop-grid">
          ${visibleStudents.length === 0 ? `<div class="asg-empty"><p>표시할 제출 답안이 없습니다.</p></div>` : visibleStudents.map((st) => {
            const sub = subMap[st.id];
            const gr = sub?.questionGrades?.[activeItem.id];
            const isSel = selectedGradeStudentIds.has(st.id);
            const badgeCls = !gr ? '' : gr.status === 'correct' ? 'is-ok' : gr.status === 'partial' ? 'is-part' : 'is-bad';
            const badgeTxt = !gr ? '미채점' : gr.status === 'correct' ? `○ ${gr.score}점` : gr.status === 'partial' ? `△ ${gr.score}점` : '× 0점';
            return `
              <div class="asg-crop-card ${isSel ? 'is-selected' : ''}" data-grade-card="${st.id}">
                <div class="asg-crop-head">
                  <input type="checkbox" ${isSel ? 'checked' : ''} tabindex="-1">
                  <strong>${anonymousGrading ? `익명 #${st.number}` : `${st.number}번 ${escapeHtml(st.name)}`}</strong>
                  ${isWorksheet ? `<button type="button" class="asg-mini-btn" data-full-sheet="${st.id}" title="전체 시험지 크게 보기 및 채점영역 수정" style="margin-left:auto;padding:2px 6px;">🔍 전체</button>` : ''}
                  <span class="asg-crop-badge ${badgeCls}">${badgeTxt}</span>
                </div>
                ${isWorksheet ? `
                  <div class="asg-crop-canvas-wrap">
                    <canvas class="asg-crop-canvas" data-crop-st="${st.id}"></canvas>
                  </div>
                ` : `
                  <div class="asg-crop-quiz-ans">
                    ${escapeHtml(String(sub?.quizAnswers?.[activeItem.id] ?? '(미응답)'))}
                  </div>
                `}
                <div class="asg-crop-fb-row">
                  <input type="text" class="asg-indiv-fb" data-indiv-fb="${st.id}" value="${escapeAttr(gr?.feedback || '')}" placeholder="개별 피드백 입력 후 Enter...">
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `}
    </div>
  `;

  bodyEl.querySelectorAll('[data-q-pick]').forEach((b) => {
    b.onclick = () => {
      editingRegions = false;
      activeQuestionId = b.dataset.qPick;
      selectedGradeStudentIds.clear();
      renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender);
    };
  });

  const regToggle = bodyEl.querySelector('#btn-toggle-region-edit');
  if (regToggle) {
    regToggle.onclick = () => {
      editingRegions = !editingRegions;
      renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender);
    };
  }

  // 영역 박스 드래그 지정/수정 에디터 (학생 답지 위에서 바로 지정 가능)
  if (editingRegions && isWorksheet) {
    const cvs = bodyEl.querySelector('#asg-region-canvas');
    const refData = regionRefStudentId ? subMap[regionRefStudentId]?.worksheetData || null : null;
    renderWorksheetComposite(cvs, asg.template, refData, regionPageIndex);

    const refSel = bodyEl.querySelector('#reg-ref-student');
    if (refSel) {
      refSel.onchange = () => {
        regionRefStudentId = refSel.value;
        renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender);
      };
    }
    const pPrev = bodyEl.querySelector('#reg-page-prev');
    const pNext = bodyEl.querySelector('#reg-page-next');
    if (pPrev) pPrev.onclick = () => { regionPageIndex = Math.max(0, regionPageIndex - 1); renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender); };
    if (pNext) pNext.onclick = () => { regionPageIndex = Math.min(pages.length - 1, regionPageIndex + 1); renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender); };

    const overlay = bodyEl.querySelector('#asg-region-overlay');
    mountRegionOverlayEditor(
      overlay,
      asg,
      regionPageIndex,
      () => Number(bodyEl.querySelector('#reg-max-score')?.value) || 10,
      () => rerender(),
    );
    return;
  }

  if (!activeItem) return;

  // 각 학생의 크롭 영역 비동기 렌더링 (배경지 + 학생 답변 합성 후 박스 크롭)
  if (isWorksheet) {
    bodyEl.querySelectorAll('[data-crop-st]').forEach((cvs) => {
      const sid = cvs.dataset.cropSt;
      renderCroppedRegion(cvs, asg.template, subMap[sid]?.worksheetData, activeItem);
    });
  }

  const anonChk = bodyEl.querySelector('#chk-anon-grade');
  if (anonChk) anonChk.onchange = () => { anonymousGrading = anonChk.checked; renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender); };
  const ungrChk = bodyEl.querySelector('#chk-only-ungraded');
  if (ungrChk) ungrChk.onchange = () => { onlyUngraded = ungrChk.checked; renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender); };

  bodyEl.querySelector('#btn-sel-all-q').onclick = () => {
    visibleStudents.forEach((s) => selectedGradeStudentIds.add(s.id));
    renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender);
  };
  bodyEl.querySelector('#btn-sel-none-q').onclick = () => {
    selectedGradeStudentIds.clear();
    renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender);
  };

  // 선택한 학생들의 문항 크롭 답안을 만능칠판으로 일괄 전송
  const sendCropsWb = bodyEl.querySelector('#btn-send-crops-wb');
  if (sendCropsWb) {
    sendCropsWb.onclick = () => {
      const ids = Array.from(selectedGradeStudentIds);
      if (ids.length === 0) {
        showToast({ title: '만능칠판으로 보낼 학생 답안을 먼저 선택해 주세요.', tone: 'minus' });
        return;
      }
      const imgs = [];
      for (const sid of ids) {
        const st = students.find((x) => x.id === sid);
        const cvs = bodyEl.querySelector(`[data-crop-st="${sid}"]`);
        if (st && cvs && cvs.width > 0) {
          imgs.push({
            name: `${st.number}번_${st.name}_${activeItem.label}.png`,
            dataUrl: cvs.toDataURL('image/png'),
          });
        }
      }
      if (imgs.length > 0) sendImagesToWhiteboard(imgs);
    };
  }

  // 학생 전체 시험지 크게 보기 모달 (모달 안에서도 채점영역 수정 가능)
  bodyEl.querySelectorAll('[data-full-sheet]').forEach((btn) => {
    btn.onclick = (e) => {
      e.stopPropagation();
      const sid = btn.dataset.fullSheet;
      const st = students.find((x) => x.id === sid);
      if (st && subMap[sid]) {
        openFullSheetModal(asg, st, subMap[sid], activeItem, rerender);
      }
    };
  });

  bodyEl.querySelectorAll('[data-grade-card]').forEach((card) => {
    card.onclick = (e) => {
      if (e.target.closest('input[type="text"]') || e.target.closest('button')) return;
      const sid = card.dataset.gradeCard;
      if (selectedGradeStudentIds.has(sid)) selectedGradeStudentIds.delete(sid);
      else selectedGradeStudentIds.add(sid);
      renderByQuestionGradingTab(bodyEl, asg, students, subMap, rerender);
    };
  });

  const applyBatchGrade = async (status, scoreVal, feedbackText = null) => {
    const ids = Array.from(selectedGradeStudentIds);
    if (ids.length === 0) {
      showToast({ title: '채점할 학생 답안을 먼저 선택해 주세요.', tone: 'minus' });
      return;
    }
    await store.update((s) => {
      for (const sid of ids) {
        const sub = s.submissions[asg.id]?.[sid];
        if (!sub) continue;
        if (!sub.questionGrades) sub.questionGrades = {};
        const prev = sub.questionGrades[activeItem.id] || {};
        sub.questionGrades[activeItem.id] = {
          status: status || prev.status || 'graded',
          score: scoreVal !== null ? scoreVal : (prev.score ?? 0),
          maxScore: activeItem.maxScore,
          feedback: feedbackText !== null ? feedbackText : (prev.feedback || ''),
        };
        sub.status = 'graded';
      }
    });
    for (const sid of ids) {
      const sub = store.getState().submissions[asg.id]?.[sid];
      if (sub) await pushSubmissionToCloud(asg.id, sid, sub);
    }
    showToast({ title: `${ids.length}명 문항 채점이 반영되었습니다!`, tone: status === 'wrong' ? 'minus' : 'plus' });
    selectedGradeStudentIds.clear();
    rerender();
  };

  bodyEl.querySelector('#btn-mark-correct').onclick = () => applyBatchGrade('correct', activeItem.maxScore);
  bodyEl.querySelector('#btn-mark-wrong').onclick = () => applyBatchGrade('wrong', 0);
  bodyEl.querySelector('#btn-mark-partial').onclick = () => {
    const val = Math.max(0, Math.min(activeItem.maxScore, Number(bodyEl.querySelector('#inp-partial-score').value) || 0));
    applyBatchGrade('partial', val);
  };
  bodyEl.querySelector('#btn-apply-batch-fb').onclick = () => {
    const txt = bodyEl.querySelector('#inp-batch-fb').value.trim();
    applyBatchGrade(null, null, txt);
  };

  // 개별 학생 문항 피드백 Enter 저장
  bodyEl.querySelectorAll('[data-indiv-fb]').forEach((inp) => {
    inp.onkeydown = async (e) => {
      if (e.key !== 'Enter') return;
      e.preventDefault();
      const sid = inp.dataset.indivFb;
      const txt = inp.value.trim();
      await store.update((s) => {
        const sub = s.submissions[asg.id]?.[sid];
        if (!sub) return;
        if (!sub.questionGrades) sub.questionGrades = {};
        const prev = sub.questionGrades[activeItem.id] || { status: 'graded', score: 0, maxScore: activeItem.maxScore };
        sub.questionGrades[activeItem.id] = { ...prev, feedback: txt };
      });
      const sub = store.getState().submissions[asg.id]?.[sid];
      if (sub) await pushSubmissionToCloud(asg.id, sid, sub);
      showToast({ title: '개별 문항 피드백을 저장했습니다.', tone: 'plus' });
    };
  });
}

/** 탭 3: 실시간 퀴즈 진행 화면 */
function renderLiveQuizTab(bodyEl, asg, students, subMap, rerender) {
  const questions = asg.quiz?.questions || [];
  const live = asg.liveQuiz || { active: false, currentIndex: 0, revealAnswer: false };
  const q = questions[live.currentIndex] || questions[0];

  if (!q) {
    bodyEl.innerHTML = `<div class="asg-empty"><p>퀴즈 문항이 없습니다.</p></div>`;
    return;
  }

  const answeredList = students.filter((st) => subMap[st.id]?.quizAnswers?.[q.id] !== undefined && subMap[st.id]?.quizAnswers?.[q.id] !== '');
  const correctList = answeredList.filter((st) => subMap[st.id]?.questionGrades?.[q.id]?.status === 'correct');

  const updateLive = async (patch) => {
    await store.update((s) => {
      const target = s.assignments.find((x) => x.id === asg.id);
      if (!target) return;
      target.liveQuiz = { ...(target.liveQuiz || { active: false, currentIndex: 0, revealAnswer: false }), ...patch };
    });
    await syncIfConnected();
    rerender();
  };

  bodyEl.innerHTML = `
    <div class="asg-live-quiz">
      <div class="asg-live-controls">
        <span class="asg-status-pill ${live.active ? 'is-on' : ''}">${live.active ? '🔴 실시간 진행 중' : '대기 중'}</span>
        <strong>${live.currentIndex + 1} / ${questions.length}번 문항</strong>
        <div style="margin-left:auto;display:flex;gap:8px;flex-wrap:wrap;">
          ${!live.active
            ? `<button type="button" class="asg-btn is-primary" id="btn-live-start">▶ 실시간 퀴즈 시작</button>`
            : `
              <button type="button" class="asg-btn is-outline" id="btn-live-prev" ${live.currentIndex <= 0 ? 'disabled' : ''}>← 이전</button>
              <button type="button" class="asg-btn is-outline" id="btn-live-reveal">${live.revealAnswer ? '정답 숨기기' : '💡 정답·해설 공개'}</button>
              <button type="button" class="asg-btn is-primary" id="btn-live-next" ${live.currentIndex >= questions.length - 1 ? 'disabled' : ''}>다음 문항 →</button>
              <button type="button" class="asg-btn is-danger-solid" id="btn-live-stop">종료</button>
            `}
        </div>
      </div>

      <div class="asg-live-question-card">
        <span class="asg-kind-badge is-quiz">${q.type === 'choice' ? '객관식' : q.type === 'ox' ? 'OX 퀴즈' : '단답형'} · ${q.points}점</span>
        <h3>${escapeHtml(q.prompt)}</h3>
        ${q.choices && q.choices.length > 0 ? `
          <div class="asg-live-choices">
            ${q.choices.map((ch, idx) => {
              const key = q.type === 'ox' ? ch : String(idx + 1);
              const pickCnt = answeredList.filter((st) => String(subMap[st.id]?.quizAnswers?.[q.id] || '').toUpperCase() === key.toUpperCase()).length;
              const isAns = live.revealAnswer && key.toUpperCase() === String(q.answer).toUpperCase();
              return `
                <div class="asg-live-choice ${isAns ? 'is-answer' : ''}">
                  <span><strong>${q.type === 'ox' ? ch : `${idx + 1}.`}</strong> ${q.type === 'ox' ? '' : escapeHtml(ch)}</span>
                  <span class="asg-live-bar-cnt">${pickCnt}명</span>
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
        ${live.revealAnswer ? `
          <div class="asg-live-explain">
            <strong>정답: ${escapeHtml(q.answer)}</strong>
            ${q.explanation ? `<p>${escapeHtml(q.explanation)}</p>` : ''}
          </div>
        ` : ''}
      </div>

      <div class="asg-live-stats">
        <span>실시간 응답: <strong>${answeredList.length} / ${students.length}명</strong></span>
        ${live.revealAnswer ? `
          <span>정답자: <strong>${correctList.length}명</strong></span>
          <button type="button" class="asg-btn is-primary is-sm" id="btn-live-reward-correct" ${correctList.length === 0 ? 'disabled' : ''}>★ 이 문항 정답자 으쓱 +1점</button>
        ` : ''}
      </div>
    </div>
  `;

  const startBtn = bodyEl.querySelector('#btn-live-start');
  if (startBtn) startBtn.onclick = () => { playSound('pickResult'); updateLive({ active: true, currentIndex: 0, revealAnswer: false }); };
  const prevBtn = bodyEl.querySelector('#btn-live-prev');
  if (prevBtn) prevBtn.onclick = () => { playSound('cardFlip'); updateLive({ currentIndex: Math.max(0, live.currentIndex - 1), revealAnswer: false }); };
  const nextBtn = bodyEl.querySelector('#btn-live-next');
  if (nextBtn) nextBtn.onclick = () => { playSound('cardFlip'); updateLive({ currentIndex: Math.min(questions.length - 1, live.currentIndex + 1), revealAnswer: false }); };
  const revBtn = bodyEl.querySelector('#btn-live-reveal');
  if (revBtn) revBtn.onclick = () => { playSound(!live.revealAnswer ? 'ladderReveal' : 'cardFlip'); updateLive({ revealAnswer: !live.revealAnswer }); };
  const stopBtn = bodyEl.querySelector('#btn-live-stop');
  if (stopBtn) stopBtn.onclick = () => updateLive({ active: false });

  const rewBtn = bodyEl.querySelector('#btn-live-reward-correct');
  if (rewBtn) {
    rewBtn.onclick = async () => {
      if (correctList.length === 0) return;
      const outcome = await applyStudentScoreBatch({
        studentIds: correctList.map((s) => s.id),
        delta: 1,
        reason: `퀴즈 ${q.number}번 정답`,
      });
      presentOutcome(outcome);
    };
  }
}

// ============================================================
// 4. 관리페이지 전용: 서버(Firebase) · 구글 드라이브 연결 설정 모달
// ============================================================
export function openCloudDriveSettingsModal(onUpdated) {
  const state = store.getState();
  const cfg = state.cloudConfig || {};
  const modalRoot = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const close = () => backdrop.remove();

  backdrop.innerHTML = `
    <div class="dialog-card is-wide">
      <div class="dialog-header">
        <h2>☁️ 서버(Firebase) · 📁 구글 드라이브 연결 설정</h2>
        <button type="button" class="dialog-close">&times;</button>
      </div>
      <div class="dialog-body" style="max-height:76vh;overflow-y:auto;">
        <div class="asg-subpanel">
          <h4>1. 파이어스토어(Firebase Firestore) 서버 연결 — 모든 학급 데이터 실시간 저장</h4>
          <p class="asg-hint">학생 명단·계정, 자리배치, 개인/모둠/황금알 점수, 점수 이력, 체크표, 뽑기 세트, 과제·제출물·첨부파일, 사이버방 등 <strong>모든 서버 데이터가 기본 Firebase 프로젝트(<code>class-score-cr2-2026</code> · <code>cr2Classes</code>)에 자동 연결·저장</strong>됩니다. 만능칠판7도 동일한 기본 프로젝트를 함께 사용할 수 있습니다.</p>
          <textarea id="cfg-fb-json" rows="4" placeholder='Firebase 웹 앱 설정(firebaseConfig)을 붙여넣으세요. 예: {"apiKey":"...","authDomain":"...","projectId":"...","appId":"..."}'>${escapeHtml(JSON.stringify(cfg.firebaseConfig || DEFAULT_FIREBASE_CONFIG, null, 2))}</textarea>
          <div class="field-row" style="margin-top:8px;">
            <label class="field-label" style="flex:1;">
              <span>학급 고유 코드 (다른 교실 PC와 동기화 시 동일 코드 입력 · 기본값: ${escapeHtml(DEFAULT_CLASS_ID)})</span>
              <input type="text" id="cfg-fb-class-id" value="${escapeAttr(cfg.classId || DEFAULT_CLASS_ID)}" placeholder="예: ${escapeAttr(DEFAULT_CLASS_ID)}">
            </label>
          </div>
          <div style="display:flex;gap:8px;align-items:center;margin-top:8px;flex-wrap:wrap;">
            <button type="button" class="asg-btn is-primary is-sm" id="btn-fb-connect">${isCloudConnected() ? '서버 설정 저장 / 재연결' : '파이어스토어 연결하기'}</button>
            <button type="button" class="asg-btn is-outline is-sm" id="btn-fb-reset-default">기본 서버값 복원</button>
            ${isCloudConnected() ? `
              <button type="button" class="asg-btn is-outline is-sm" id="btn-fb-pull-full">📥 서버에서 학급 전체 데이터 불러오기</button>
              <button type="button" class="asg-btn is-danger-solid is-sm" id="btn-fb-disconnect">연결 해제</button>
            ` : ''}
            <span class="asg-hint" style="margin:0;">상태: <strong>${isCloudConnected() ? `☁️ 연결됨 (학급코드: ${escapeHtml(cfg.classId)})` : '로컬 모드'}</strong></span>
          </div>
        </div>

        <div class="asg-subpanel" style="margin-top:12px;">
          <h4>2. 구글 드라이브 연결 (선택 사항 — 미연결 시에도 모든 파일이 파이어스토어에 저장됨)</h4>
          <p class="asg-hint">
            1) 아래 <strong>[Apps Script 코드 복사]</strong> → <a href="https://script.google.com" target="_blank" rel="noopener noreferrer">script.google.com</a> 새 프로젝트에 붙여넣기 → <strong>[배포 → 새 배포 → 웹 앱 (액세스: 모든 사용자)]</strong><br>
            2) 발급된 웹 앱 URL을 아래에 붙여넣고 저장하면 학생 페이지에도 자동 적용됩니다.
          </p>
          <div style="margin-bottom:8px;">
            <button type="button" class="asg-btn is-outline is-sm" id="btn-copy-gas">📋 Google Apps Script 코드 복사</button>
          </div>
          <div class="field-row">
            <label class="field-label" style="flex:2;">
              <span>구글 드라이브 웹 앱 URL</span>
              <input type="url" id="cfg-drive-url" value="${escapeAttr(cfg.driveBridgeUrl || '')}" placeholder="https://script.google.com/macros/s/.../exec">
            </label>
            <label class="field-label" style="flex:1;">
              <span>저장 폴더명</span>
              <input type="text" id="cfg-drive-folder" value="${escapeAttr(cfg.driveFolderName || '클래스레볼루션2')}" placeholder="클래스레볼루션2">
            </label>
          </div>
          <div style="display:flex;gap:8px;margin-top:8px;">
            <button type="button" class="asg-btn is-outline is-sm" id="btn-drive-test">🔍 연결 테스트</button>
            <button type="button" class="asg-btn is-primary is-sm" id="btn-drive-save">드라이브 설정 저장</button>
          </div>
        </div>
      </div>
      <div class="dialog-footer">
        <button type="button" class="btn-ghost" data-close>닫기</button>
      </div>
    </div>
  `;

  modalRoot.appendChild(backdrop);
  backdrop.querySelector('.dialog-close').onclick = close;
  backdrop.querySelector('[data-close]').onclick = close;
  backdrop.onclick = (e) => { if (e.target === backdrop) close(); };

  backdrop.querySelector('#btn-fb-connect').onclick = async () => {
    try {
      const parsed = parseFirebaseConfig(backdrop.querySelector('#cfg-fb-json').value);
      const inputClassId = backdrop.querySelector('#cfg-fb-class-id')?.value.trim() || cfg.classId || '';
      const classId = await connectTeacherCloud(parsed, inputClassId, {
        onRemoteSubmissions: (grouped) => mergeRemoteSubmissions(grouped),
        onRemoteTeacherState: (remoteData, remoteUpdatedAt) =>
          store.applyCloudSnapshot(remoteData, { remoteUpdatedAt, classId }),
      });
      await store.update((s) => {
        s.cloudConfig.firebaseConfig = parsed;
        s.cloudConfig.classId = classId;
        s.cloudConfig.manuallyDisconnected = false;
      }, null, { systemSync: true });
      // 서버 우선(Server-First): 서버에 학급 데이터가 이미 있으면 무조건 서버 데이터를 내려받아 복원
      const existingRemote = await pullTeacherStateFromCloud().catch(() => null);
      if (existingRemote) {
        await store.applyCloudSnapshot(existingRemote, { force: true, remoteUpdatedAt: Number(existingRemote.updatedAt || 0), classId });
        setCloudHandshakeDone(true, existingRemote.cloudRev || 0);
        showToast({ title: '파이어스토어 서버의 최신 학급 데이터를 불러왔습니다!', tone: 'plus' });
        close();
        if (typeof onUpdated === 'function') onUpdated();
        return;
      }
      setCloudHandshakeDone(true, 0);
      if (hasRealClassData(store.getState())) {
        const syncRes = await syncTeacherStateToCloud(store.getState());
        if (syncRes) await store.markCloudSynced(syncRes.classId, syncRes.rev, syncRes.updatedAt);
      }
      showToast({ title: '파이어스토어 서버에 연결되었습니다!', tone: 'plus' });
      close();
      if (typeof onUpdated === 'function') onUpdated();
    } catch (err) {
      showToast({ title: '서버 연결 실패', detail: err.message, tone: 'minus' });
    }
  };

  const pullFullBtn = backdrop.querySelector('#btn-fb-pull-full');
  if (pullFullBtn) {
    pullFullBtn.onclick = async () => {
      try {
        const remote = await pullTeacherStateFromCloud();
        if (!remote) {
          showToast({ title: '서버에 저장된 교사 학급 스냅샷이 아직 없습니다.', tone: 'minus' });
          return;
        }
        if (!confirm('서버에 저장된 최신 학급 전체 데이터로 현재 기기 화면을 동기화할까요?')) return;
        await store.applyCloudSnapshot(remote, { force: true });
        playSound('restoreDone');
        showToast({ title: '서버 학급 전체 데이터를 성공적으로 불러왔습니다!', tone: 'plus' });
        close();
        if (typeof onUpdated === 'function') onUpdated();
      } catch (err) {
        showToast({ title: '불러오기 실패', detail: err.message, tone: 'minus' });
      }
    };
  }

  const resetDefBtn = backdrop.querySelector('#btn-fb-reset-default');
  if (resetDefBtn) {
    resetDefBtn.onclick = () => {
      backdrop.querySelector('#cfg-fb-json').value = JSON.stringify(DEFAULT_FIREBASE_CONFIG, null, 2);
      backdrop.querySelector('#cfg-fb-class-id').value = DEFAULT_CLASS_ID;
      showToast({ title: '기본 Firebase 프로젝트(class-score-cr2-2026) 설정값을 채웠습니다.' });
    };
  }

  const discBtn = backdrop.querySelector('#btn-fb-disconnect');
  if (discBtn) {
    discBtn.onclick = async () => {
      if (!confirm('서버 연결을 해제하고 로컬 모드로 전환할까요?')) return;
      disconnectCloud();
      await store.update((s) => {
        s.cloudConfig.firebaseConfig = null;
        s.cloudConfig.manuallyDisconnected = true;
      });
      showToast({ title: '서버 연결이 해제되었습니다.' });
      close();
      if (typeof onUpdated === 'function') onUpdated();
    };
  }

  backdrop.querySelector('#btn-copy-gas').onclick = async () => {
    try {
      await navigator.clipboard.writeText(GOOGLE_APPS_SCRIPT_TEMPLATE);
      showToast({ title: 'Google Apps Script 코드를 복사했습니다!', tone: 'plus' });
    } catch {
      prompt('아래 코드를 복사해 script.google.com에 붙여넣으세요:', GOOGLE_APPS_SCRIPT_TEMPLATE);
    }
  };

  backdrop.querySelector('#btn-drive-test').onclick = async () => {
    const url = backdrop.querySelector('#cfg-drive-url').value.trim();
    const folder = backdrop.querySelector('#cfg-drive-folder').value.trim() || '클래스레볼루션2';
    try {
      showToast({ title: '구글 드라이브 연결 테스트 중...' });
      const res = await testDriveBridge(url, folder);
      showToast({ title: `구글 드라이브 '${res.folderName}' 폴더 연결 성공!`, tone: 'plus' });
    } catch (err) {
      showToast({ title: '드라이브 연결 실패', detail: err.message, tone: 'minus' });
    }
  };

  backdrop.querySelector('#btn-drive-save').onclick = async () => {
    const url = backdrop.querySelector('#cfg-drive-url').value.trim();
    const folder = backdrop.querySelector('#cfg-drive-folder').value.trim() || '클래스레볼루션2';
    await store.update((s) => {
      s.cloudConfig.driveBridgeUrl = url;
      s.cloudConfig.driveFolderName = folder;
    });
    await syncIfConnected();
    showToast({ title: '구글 드라이브 설정이 저장되었습니다!', tone: 'plus' });
    if (typeof onUpdated === 'function') onUpdated();
  };
}

/** 학생 전용 접속 링크 안내 모달 */
function openStudentLinkModal() {
  const state = store.getState();
  const cfg = state.cloudConfig || {};
  const studentUrl = buildStudentConnectUrl(cfg.firebaseConfig, cfg.classId, location.href);
  const modalRoot = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  const close = () => backdrop.remove();

  backdrop.innerHTML = `
    <div class="dialog-card">
      <div class="dialog-header">
        <h2>🔗 학생 전용 과제 접속 주소</h2>
        <button type="button" class="dialog-close">&times;</button>
      </div>
      <div class="dialog-body">
        <p class="asg-hint">
          ${cfg.firebaseConfig
            ? '이 링크로 접속한 학생 기기는 <strong>관리페이지 서버에 자동 연결</strong>되며, 아이디와 비밀번호만 입력해 로그인합니다.'
            : '현재 <strong>로컬 모드</strong>입니다. 같은 컴퓨터 브라우저 테스트용으로 바로 열어볼 수 있으며, 다른 기기 학생 접속을 위해 [서버·드라이브 설정]에서 Firebase를 연결해 주세요.'}
        </p>
        <textarea id="asg-student-url-box" rows="3" readonly style="font-size:12px;">${escapeHtml(studentUrl)}</textarea>
        <div style="display:flex;gap:8px;margin-top:10px;">
          <button type="button" class="asg-btn is-primary" id="btn-copy-st-url">📋 접속 링크 복사</button>
          <a class="asg-btn is-outline" href="${escapeAttr(studentUrl)}" target="_blank" rel="noopener noreferrer">새 탭으로 미리보기</a>
        </div>
      </div>
      <div class="dialog-footer">
        <button type="button" class="btn-ghost" data-close>닫기</button>
      </div>
    </div>
  `;

  modalRoot.appendChild(backdrop);
  backdrop.querySelector('.dialog-close').onclick = close;
  backdrop.querySelector('[data-close]').onclick = close;
  backdrop.onclick = (e) => { if (e.target === backdrop) close(); };
  backdrop.querySelector('#btn-copy-st-url').onclick = async () => {
    try {
      await navigator.clipboard.writeText(studentUrl);
      showToast({ title: '학생 접속 링크를 복사했습니다!', tone: 'plus' });
    } catch {
      backdrop.querySelector('#asg-student-url-box').select();
    }
  };
}

/** 원격 Firestore 제출물을 로컬 스토어에 안전 병합 */
export async function mergeRemoteSubmissions(grouped) {
  if (!grouped || typeof grouped !== 'object') return;
  await store.update((s) => {
    if (!s.submissions) s.submissions = {};
    for (const [asgId, stMap] of Object.entries(grouped)) {
      if (!s.submissions[asgId]) s.submissions[asgId] = {};
      for (const [stId, remoteSub] of Object.entries(stMap)) {
        const local = s.submissions[asgId][stId];
        if (!local || (remoteSub.updatedAt || 0) >= (local.updatedAt || 0)) {
          s.submissions[asgId][stId] = remoteSub;
        }
      }
    }
  }, null, { systemSync: true });
}

/** 오프라인 수정 기록과 서버 데이터가 충돌할 때 JSON 백업 안내 및 선택 모달 */
function openOfflineConflictModal({ localState, remoteState, classId, onChooseServer, onChooseLocal }) {
  const existingModal = document.getElementById('offline-conflict-modal');
  if (existingModal) existingModal.remove();

  const modalRoot = document.getElementById('modal-root') || document.body;
  const backdrop = document.createElement('div');
  backdrop.id = 'offline-conflict-modal';
  backdrop.className = 'modal-backdrop';

  const localStudents = (localState?.students || []).filter((s) => !s.trashed).length;
  const remoteStudents = (remoteState?.students || []).filter((s) => !s.trashed).length;
  const localGroups = (localState?.groups || []).length;
  const remoteGroups = (remoteState?.groups || []).length;
  const localTimeTxt = localState?.updatedAt ? new Date(localState.updatedAt).toLocaleString('ko-KR') : '기록 없음';
  const remoteTimeTxt = remoteState?.updatedAt ? new Date(remoteState.updatedAt).toLocaleString('ko-KR') : '기록 없음';

  backdrop.innerHTML = `
    <div class="dialog-card" style="width:min(94vw, 520px);">
      <div class="dialog-header">
        <h2>⚠️ 오프라인 작업 충돌 · 백업 안내</h2>
      </div>
      <div class="dialog-body" style="display:flex;flex-direction:column;gap:12px;">
        <p style="margin:0;font-size:13.5px;line-height:1.55;color:#4a4134;">
          오프라인 상태에서 수정한 로컬 데이터가 서버(<code>${escapeHtml(classId)}</code>)의 데이터와 다릅니다.<br>
          <strong>작업 내용이 사라지지 않도록 먼저 JSON 백업 파일을 저장</strong>한 뒤 적용할 데이터를 선택해 주세요.
        </p>
        <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;">
          <div style="padding:10px 12px;border-radius:10px;background:#eef6ff;border:1.5px solid #9cc8f5;">
            <strong style="display:block;font-size:13px;color:#145ea8;margin-bottom:4px;">☁️ 서버 최신 데이터</strong>
            <div style="font-size:12.5px;color:#3b4958;line-height:1.5;">
              학생 ${remoteStudents}명 · 모둠 ${remoteGroups}개<br>
              저장 시각: ${escapeHtml(remoteTimeTxt)}
            </div>
          </div>
          <div style="padding:10px 12px;border-radius:10px;background:#fff8eb;border:1.5px solid #f0c97a;">
            <strong style="display:block;font-size:13px;color:#9a5d00;margin-bottom:4px;">💻 이 기기 오프라인 작업</strong>
            <div style="font-size:12.5px;color:#5a4d36;line-height:1.5;">
              학생 ${localStudents}명 · 모둠 ${localGroups}개<br>
              수정 시각: ${escapeHtml(localTimeTxt)}
            </div>
          </div>
        </div>
        <button type="button" class="btn-outline" id="btn-conflict-backup-json" style="width:100%;justify-content:center;font-weight:800;border-color:#2b8be0;color:#145ea8;background:#f4f9ff;">
          💾 먼저 이 기기 오프라인 작업 JSON 백업 다운로드
        </button>
        <div id="conflict-backup-done" style="display:none;font-size:12px;font-weight:700;color:#1c7c4d;text-align:center;">
          ✓ 오프라인 작업 JSON 백업 파일을 저장했습니다. 이제 아래에서 동기화 방향을 선택하세요.
        </div>
      </div>
      <div class="dialog-footer" style="justify-content:space-between;flex-wrap:wrap;gap:8px;">
        <button type="button" class="btn-outline" id="btn-conflict-use-local" style="color:#a8223b;border-color:#eb99a8;">이 기기 작업으로 서버 덮어쓰기</button>
        <button type="button" class="btn-yellow" id="btn-conflict-use-server">☁️ 서버 최신 데이터 불러오기 (권장)</button>
      </div>
    </div>
  `;

  modalRoot.appendChild(backdrop);

  backdrop.querySelector('#btn-conflict-backup-json').onclick = () => {
    window.dispatchEvent(new CustomEvent('class123:trigger-json-backup', { detail: { prefix: 'class123-offline-backup' } }));
    const doneEl = backdrop.querySelector('#conflict-backup-done');
    if (doneEl) doneEl.style.display = 'block';
  };
  backdrop.querySelector('#btn-conflict-use-server').onclick = async () => {
    backdrop.remove();
    if (typeof onChooseServer === 'function') await onChooseServer();
  };
  backdrop.querySelector('#btn-conflict-use-local').onclick = async () => {
    if (!confirm('서버의 기존 데이터를 이 기기의 오프라인 작업으로 덮어쓸까요? (먼저 JSON 백업을 권장합니다)')) return;
    backdrop.remove();
    if (typeof onChooseLocal === 'function') await onChooseLocal();
  };
}

/**
 * 앱 시작 시 파이어스토어 자동 연결 — 무조건 서버 우선(Server-First) + 오프라인 알림 및 충돌 시 백업 안내
 * - 평소 온라인 접속 시: 서버에 데이터가 있으면 로컬 상태와 무관하게 무조건 100% 서버 데이터를 내려받아 복원
 * - 오프라인 상태에서 수정한 기록(editedWhileOffline)이 남아 있을 때만: 자동 덮어쓰기 대신 JSON 백업 안내·선택 모달 표시
 */
export async function initTeacherCloudAutoConnect() {
  const cfg = store.getState().cloudConfig;
  if (cfg?.manuallyDisconnected || !cfg?.firebaseConfig || !cfg?.classId) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    window.dispatchEvent(new CustomEvent('class123:cloud-offline', { detail: { offline: true } }));
    return;
  }
  try {
    const classId = await connectTeacherCloud(cfg.firebaseConfig, cfg.classId, {
      onRemoteSubmissions: (grouped) => mergeRemoteSubmissions(grouped),
      onRemoteTeacherState: (remoteData, remoteUpdatedAt) =>
        store.applyCloudSnapshot(remoteData, { remoteUpdatedAt, classId: cfg.classId }),
    });

    const existingRemote = await pullTeacherStateFromCloud().catch(() => null);
    window.dispatchEvent(new CustomEvent('class123:cloud-offline', { detail: { offline: false } }));

    if (existingRemote) {
      const curLocal = store.getState();
      const remoteRev = Math.max(0, Math.trunc(Number(existingRemote.cloudRev || 0)));
      const remoteTime = Number(existingRemote.updatedAt || 0);

      // 오프라인에서 직접 수정한 기록이 있는 경우에만 백업 안내 + 충돌 해결 모달 표시
      if (curLocal?.editedWhileOffline && hasRealClassData(curLocal)) {
        openOfflineConflictModal({
          localState: curLocal,
          remoteState: existingRemote,
          classId,
          onChooseServer: async () => {
            await store.applyCloudSnapshot(existingRemote, { force: true, remoteUpdatedAt: remoteTime, classId });
            store.wasFreshlyCreated = false;
            setCloudHandshakeDone(true, remoteRev);
            showToast({ title: '서버의 최신 학급 데이터를 불러왔습니다.', tone: 'plus' });
          },
          onChooseLocal: async () => {
            setCloudHandshakeDone(true, remoteRev);
            const res = await syncTeacherStateToCloud(store.getState());
            if (res) await store.markCloudSynced(res.classId, res.rev, res.updatedAt);
            store.wasFreshlyCreated = false;
            showToast({ title: '이 기기의 오프라인 작업을 서버에 반영했습니다.', tone: 'plus' });
          },
        });
        return;
      }

      await store.applyCloudSnapshot(existingRemote, { force: true, remoteUpdatedAt: remoteTime, classId });
      store.wasFreshlyCreated = false;
      setCloudHandshakeDone(true, remoteRev);
      return;
    }

    // 서버가 완전히 비어 있는 최초 상태: 접속 시 자동 업로드하지 않고 교사가 첫 편집을 할 때 저장되도록 핸드셰이크만 완료
    store.wasFreshlyCreated = false;
    setCloudHandshakeDone(true, 0);
  } catch (err) {
    console.warn('[CR2 Cloud] auto-connect skipped:', err);
    window.dispatchEvent(new CustomEvent('class123:cloud-offline', { detail: { offline: true } }));
  }
}
