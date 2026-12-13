// 클래스123 디자인 통합 관리 허브 — 학생 명단 관리 · 학생 계정 관리 · 점수/카드 일괄 관리 · 점수 이력 · 초기화
// 모든 변경 사항은 로컬 IndexedDB 및 연결된 Firebase Firestore에 즉시 동기화됨

import { store, getStillAvatarUrl, uid } from '../store.js';
import { applyDirectAdjustments, undoHistoryEntry, resetScores } from '../score-engine.js';
import { openScoreComposer, openScoreCardManagerModal, showToast, escapeHtml, escapeAttr } from '../effects.js';
import { playSound } from '../audio.js';
import { openStudentEditModal } from './students.js';
import { openCloudDriveSettingsModal } from './assignments.js';
import { buildStudentConnectUrl, isCloudConnected } from '../cloud-sync.js';

let activeTab = 'roster'; // 'roster' | 'accounts' | 'adjust' | 'history' | 'reset'
let historyFilterKind = 'all';
let historyQuery = '';
let rosterSearch = '';
let showPasteDrawer = false;
let showTrashDrawer = false;
const selectedRosterIds = new Set();
let lastClickedRosterIdx = -1;

export function setBulkScoreTab(tab) {
  if (['roster', 'accounts', 'adjust', 'history', 'reset'].includes(tab)) {
    activeTab = tab;
  }
}

export function renderBulkScoreView(root) {
  if (!root) return;
  const state = store.getState();
  const students = state.students.filter((s) => !s.trashed).sort((a, b) => a.number - b.number);
  const activeIdSet = new Set(students.map((s) => s.id));
  for (const id of Array.from(selectedRosterIds)) {
    if (!activeIdSet.has(id)) selectedRosterIds.delete(id);
  }
  const trashed = state.students.filter((s) => s.trashed).sort((a, b) => a.number - b.number);
  const groups = [...(state.groups || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const groupMap = Object.fromEntries(groups.map((g) => [g.id, g.name]));
  const cloudOn = isCloudConnected();

  root.innerHTML = `
    <div class="bulk-shell c123-mgmt-shell">
      <div class="bulk-header c123-mgmt-header">
        <div class="c123-mgmt-title-wrap">
          <h2>
            <i class="sp-icon sp-sprout-green" aria-hidden="true"></i>
            <span>학생 · 계정 · 점수 통합 관리</span>
          </h2>
          <button type="button" class="c123-cloud-chip ${cloudOn ? 'is-on' : ''}" id="btn-mgmt-cloud-cfg" title="파이어스토어 서버 연결 설정">
            ${cloudOn ? `☁️ Firestore 연결됨 (${escapeHtml(state.cloudConfig?.classId || '')})` : '☁️ 로컬 모드 · 서버 연결'}
          </button>
        </div>

        <div class="bulk-tabs c123-tabs" role="tablist">
          <button type="button" class="bulk-tab ${activeTab === 'roster' ? 'is-active' : ''}" data-bulk-tab="roster">
            👥 학생관리 (${students.length})
          </button>
          <button type="button" class="bulk-tab ${activeTab === 'accounts' ? 'is-active' : ''}" data-bulk-tab="accounts">
            🔑 학생계정관리
          </button>
          <button type="button" class="bulk-tab ${activeTab === 'adjust' ? 'is-active' : ''}" data-bulk-tab="adjust">
            🌱 점수관리
          </button>
          <button type="button" class="bulk-tab ${activeTab === 'history' ? 'is-active' : ''}" data-bulk-tab="history">
            📜 점수이력 (${state.history.length})
          </button>
          <button type="button" class="bulk-tab ${activeTab === 'reset' ? 'is-active' : ''}" data-bulk-tab="reset">
            ↺ 초기화
          </button>
        </div>
      </div>

      ${activeTab === 'roster' ? renderRosterPanel(state, students, trashed, groups) : ''}
      ${activeTab === 'accounts' ? renderAccountsPanel(state, students, groupMap) : ''}
      ${activeTab === 'adjust' ? renderAdjustPanel(state, students, groups, groupMap) : ''}
      ${activeTab === 'history' ? renderHistoryPanel(state.history) : ''}
      ${activeTab === 'reset' ? renderResetPanel(students, state.growth) : ''}
    </div>
  `;

  bindUnifiedMgmtEvents(root, state, students, groups);
}

// ============================================================
// 1. 학생 명단 관리 패널 (추가 · 개별편집 · 명단 붙여넣기 · 휴지통)
// ============================================================
function renderRosterPanel(state, students, trashed, groups) {
  const q = rosterSearch.trim().toLowerCase();
  const filtered = q
    ? students.filter((s) => `${s.number} ${s.name}`.toLowerCase().includes(q))
    : students;
  const allFilteredSelected = filtered.length > 0 && filtered.every((s) => selectedRosterIds.has(s.id));
  const selectedCount = selectedRosterIds.size;

  return `
    <div class="bulk-panel">
      <div class="bulk-toolbar">
        <div class="c123-toolbar-group">
          <input type="search" id="roster-search-inp" class="c123-input" value="${escapeAttr(rosterSearch)}" placeholder="번호 또는 이름 검색..." style="width:196px;">
          <button type="button" class="btn-outline ${showPasteDrawer ? 'is-active-soft' : ''}" id="btn-toggle-paste-drawer">
            📋 명단 일괄 붙여넣기
          </button>
          <button type="button" class="btn-outline ${showTrashDrawer ? 'is-active-soft' : ''}" id="btn-toggle-trash-drawer">
            🗑 휴지통 (${trashed.length})
          </button>
        </div>
        <div class="c123-toolbar-group">
          <button type="button" class="btn-outline" id="btn-roster-add-new">+ 새 학생 추가</button>
          <button type="button" class="btn-yellow" id="btn-roster-save-inline">명단 변경 저장</button>
        </div>
      </div>

      ${selectedCount > 0 ? `
        <div class="c123-batch-bar" role="region" aria-label="선택 학생 일괄 작업">
          <div class="c123-toolbar-group">
            <span class="c123-selected-badge">✓ ${selectedCount}명 선택됨</span>
            <button type="button" class="btn-outline is-sm" id="btn-roster-sel-clear">선택 해제</button>
          </div>
          <div class="c123-toolbar-group">
            <select id="roster-batch-group" class="c123-select" aria-label="일괄 배정할 모둠">
              <option value="__UNASSIGN__">미배치로 변경</option>
              ${groups.map((g) => `<option value="${g.id}">${escapeHtml(g.name)}</option>`).join('')}
            </select>
            <button type="button" class="btn-outline is-sm" id="btn-roster-batch-group">모둠 일괄 변경</button>
            <span class="c123-v-sep" aria-hidden="true"></span>
            <button type="button" class="btn-outline is-sm" data-roster-batch-gender="F">여자</button>
            <button type="button" class="btn-outline is-sm" data-roster-batch-gender="M">남자</button>
            <span class="c123-v-sep" aria-hidden="true"></span>
            <button type="button" class="btn-outline is-sm" data-roster-batch-absent="false">출석</button>
            <button type="button" class="btn-outline is-sm" data-roster-batch-absent="true">결석</button>
            <span class="c123-v-sep" aria-hidden="true"></span>
            <button type="button" class="btn-outline is-sm" id="btn-roster-batch-score">🌱 점수 부여</button>
            <button type="button" class="btn-danger-outline is-sm" id="btn-roster-batch-trash">🗑 선택 삭제</button>
          </div>
        </div>
      ` : ''}

      ${showPasteDrawer ? `
        <div class="c123-subdrawer">
          <div class="c123-subdrawer-head">
            <strong>📋 엑셀 · 한글 명단 일괄 붙여넣기</strong>
            <span>형식: <code>이름</code> 또는 <code>번호 [Tab/쉼표] 이름 [Tab/쉼표] 성별(남/여) [Tab/쉼표] 모둠명</code> (Tab 키 직접 입력 지원 · 한 줄에 1명)</span>
          </div>
          <textarea id="paste-roster-area" class="c123-textarea" rows="4" placeholder="예:&#10;1&#9;김하늘&#9;여&#9;그룹 1&#10;2&#9;이도윤&#9;남&#9;그룹 1"></textarea>
          <div class="c123-subdrawer-foot">
            <button type="button" class="btn-outline" id="btn-paste-append">기존 명단에 추가</button>
            <button type="button" class="btn-yellow" id="btn-paste-replace">기존 명단 전체 교체</button>
          </div>
        </div>
      ` : ''}

      ${showTrashDrawer ? `
        <div class="c123-subdrawer is-trash">
          <strong style="display:block;margin-bottom:8px;">🗑 학생 휴지통 (${trashed.length}명)</strong>
          ${trashed.length === 0 ? `<p style="margin:0;font-size:12.5px;color:#8c8374;">휴지통이 비어 있습니다.</p>` : `
            <div class="c123-trash-grid">
              ${trashed.map((t) => `
                <div class="c123-trash-item">
                  <img src="${getStillAvatarUrl(t.avatarId)}" alt="" style="width:26px;height:30px;object-fit:contain;">
                  <span><strong>${t.number}번 ${escapeHtml(t.name)}</strong> (${t.score}점)</span>
                  <div class="c123-cell-actions" style="margin-left:auto;">
                    <button type="button" class="btn-outline is-sm" data-restore-st="${t.id}">복원</button>
                    <button type="button" class="btn-danger-outline is-sm" data-purge-st="${t.id}">영구삭제</button>
                  </div>
                </div>
              `).join('')}
            </div>
          `}
        </div>
      ` : ''}

      <div class="bulk-table-scroll">
        <table class="bulk-table c123-roster-table">
          <thead>
            <tr>
              <th class="col-chk">
                <input type="checkbox" class="c123-chk" id="roster-chk-all" ${allFilteredSelected ? 'checked' : ''} aria-label="전체 학생 선택" title="전체 선택/해제">
              </th>
              <th class="is-center" style="width:82px;">번호</th>
              <th class="is-center" style="width:68px;">캐릭터</th>
              <th style="width:168px;">학생 이름</th>
              <th class="is-center" style="width:104px;">성별</th>
              <th style="width:154px;">소속 모둠</th>
              <th class="is-center" style="width:104px;">출결</th>
              <th>쑥쑥점수</th>
              <th class="is-center" style="width:156px;">개별 관리</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.length === 0 ? `
              <tr><td colspan="9" style="text-align:center;padding:34px;color:#999;">표시할 학생이 없습니다.</td></tr>
            ` : filtered.map((st, rowIdx) => {
              const isChecked = selectedRosterIds.has(st.id);
              return `
              <tr data-roster-row="${st.id}" class="${isChecked ? 'is-row-selected' : ''}">
                <td class="col-chk">
                  <input type="checkbox" class="c123-chk" data-roster-chk="${st.id}" data-roster-idx="${rowIdx}" ${isChecked ? 'checked' : ''} aria-label="${escapeAttr(st.name)} 선택">
                </td>
                <td class="is-center">
                  <input type="number" class="bulk-num-input" data-r-num="${st.id}" min="1" max="999" value="${st.number}" style="width:64px;">
                </td>
                <td class="is-center">
                  <button type="button" class="c123-avatar-cell-btn" data-open-st-modal="${st.id}" title="클릭하여 70종 캐릭터 변경">
                    <img src="${getStillAvatarUrl(st.avatarId)}" alt="">
                  </button>
                </td>
                <td>
                  <input type="text" class="c123-input" data-r-name="${st.id}" maxlength="20" value="${escapeAttr(st.name)}" style="width:148px;font-weight:800;">
                </td>
                <td class="is-center">
                  <select class="c123-select" data-r-gender="${st.id}" style="width:86px;">
                    <option value="F" ${st.gender !== 'M' ? 'selected' : ''}>여자</option>
                    <option value="M" ${st.gender === 'M' ? 'selected' : ''}>남자</option>
                  </select>
                </td>
                <td>
                  <select class="c123-select" data-r-group="${st.id}" style="width:136px;">
                    <option value="">미배치</option>
                    ${groups.map((g) => `<option value="${g.id}" ${st.groupId === g.id ? 'selected' : ''}>${escapeHtml(g.name)}</option>`).join('')}
                  </select>
                </td>
                <td class="is-center">
                  <label class="c123-inline-chk ${st.absent ? 'is-absent' : ''}">
                    <input type="checkbox" data-r-absent="${st.id}" ${st.absent ? 'checked' : ''}>
                    <span>${st.absent ? '결석' : '출석'}</span>
                  </label>
                </td>
                <td>
                  <div class="c123-score-inline">
                    <strong style="color:${st.score < 0 ? 'var(--red-penalty)' : 'var(--blue-score)'};font-size:15px;">${st.score}점</strong>
                    <span>(+${st.positive} / -${st.negative})</span>
                  </div>
                </td>
                <td class="is-center">
                  <div class="c123-cell-actions">
                    <button type="button" class="btn-outline is-sm" data-open-st-modal="${st.id}">아바타·상세</button>
                    <button type="button" class="btn-danger-outline is-sm" data-trash-st="${st.id}" title="휴지통으로 이동">삭제</button>
                  </div>
                </td>
              </tr>
            `;}).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ============================================================
// 2. 학생 계정 · 접속 관리 패널 (ID/PW · 일괄생성 · 접속 링크 · 서버)
// ============================================================
function renderAccountsPanel(state, students, groupMap) {
  const cfg = state.cloudConfig || {};
  const studentUrl = buildStudentConnectUrl(cfg.firebaseConfig, cfg.classId, location.href);
  const cloudOn = isCloudConnected();

  return `
    <div class="bulk-panel">
      <div class="c123-connect-banner">
        <div class="c123-connect-info">
          <strong>🔗 학생 대시보드 접속 주소 ${cloudOn ? '<span class="c123-tag-ok">실시간 서버 연동 중</span>' : '<span class="c123-tag-warn">로컬 브라우저 모드</span>'}</strong>
          <input type="text" class="c123-url-preview" id="mgmt-student-url-inp" value="${escapeAttr(studentUrl)}" readonly>
        </div>
        <div class="c123-connect-actions">
          <button type="button" class="btn-yellow" id="btn-mgmt-copy-url">📋 접속 링크 복사</button>
          <a class="btn-outline" href="${escapeAttr(studentUrl)}" target="_blank" rel="noopener noreferrer" style="text-decoration:none;display:inline-flex;align-items:center;">새 탭 열기</a>
          <button type="button" class="btn-outline" id="btn-mgmt-copy-sheet">📄 계정 안내표 복사</button>
        </div>
      </div>

      <div class="bulk-toolbar">
        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
          <button type="button" class="btn-outline" id="btn-acc-auto-num">번호별 자동생성 (s01 / 1234)</button>
          <button type="button" class="btn-outline" id="btn-acc-rand-pw">4자리 랜덤 비밀번호</button>
          <button type="button" class="btn-outline" id="btn-acc-allow-all">전체 로그인 허용</button>
          <button type="button" class="btn-outline" id="btn-acc-block-all">전체 로그인 차단</button>
        </div>
        <button type="button" class="btn-yellow" id="btn-acc-save-all">학생 계정 일괄 저장</button>
      </div>

      <div class="bulk-table-scroll">
        <table class="bulk-table">
          <thead>
            <tr>
              <th style="width:64px;">번호</th>
              <th style="width:180px;">학생</th>
              <th style="width:130px;">모둠</th>
              <th style="width:200px;">접속 아이디 (ID)</th>
              <th style="width:200px;">비밀번호 (PW)</th>
              <th>로그인 허용</th>
            </tr>
          </thead>
          <tbody>
            ${students.map((st) => `
              <tr data-acc-row="${st.id}">
                <td><strong>${st.number}</strong></td>
                <td>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <img src="${getStillAvatarUrl(st.avatarId)}" alt="" style="width:26px;height:32px;object-fit:contain;">
                    <strong>${escapeHtml(st.name)}</strong>
                  </div>
                </td>
                <td><span class="c123-group-badge">${escapeHtml(groupMap[st.groupId] || '미배치')}</span></td>
                <td>
                  <input type="text" class="c123-input" data-acc-id="${st.id}" maxlength="24" value="${escapeAttr(st.loginId || `s${String(st.number).padStart(2, '0')}`)}" style="width:165px;font-weight:700;">
                </td>
                <td>
                  <input type="text" class="c123-input" data-acc-pw="${st.id}" maxlength="24" value="${escapeAttr(st.loginPw ?? '1234')}" style="width:165px;font-family:monospace;font-weight:700;">
                </td>
                <td>
                  <label class="c123-inline-chk">
                    <input type="checkbox" data-acc-en="${st.id}" ${st.loginEnabled !== false ? 'checked' : ''}>
                    <span style="color:${st.loginEnabled !== false ? '#3b7a12' : '#c92646'};font-weight:800;">
                      ${st.loginEnabled !== false ? '접속 허용' : '차단됨'}
                    </span>
                  </label>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ============================================================
// 3. 점수 · 카드 · 코인 일괄 관리 패널
// ============================================================
function renderAdjustPanel(state, students, groups, groupMap) {
  const coinsMap = state.cyberRoom?.coins || {};
  const baseMode = state.wbScoreboard?.baseGroupMode === 'avg' ? 'avg' : 'sum';
  const specialScores = state.wbScoreboard?.specialGroupScores || {};

  return `
    <div class="bulk-panel">
      <div class="bulk-toolbar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <input type="text" id="bulk-adjust-reason" class="c123-input" value="교사 직접 점수 조정" placeholder="조정 사유" style="width:190px;">
          <button type="button" class="btn-outline" id="btn-mgmt-score-cards" style="border-color:#e5a800;background:#fffbeb;color:#784f04;font-weight:800;">
            🔖 으쓱·머쓱 카드 편집
          </button>
          <label style="display:inline-flex;align-items:center;gap:5px;font-size:12.5px;font-weight:800;color:#5a5042;">
            <span>모둠점수 기준:</span>
            <select id="mgmt-group-score-mode" class="c123-select">
              <option value="sum" ${baseMode === 'sum' ? 'selected' : ''}>모둠원 합산</option>
              <option value="avg" ${baseMode === 'avg' ? 'selected' : ''}>모둠원 평균</option>
            </select>
          </label>
        </div>
        <div style="display:flex;gap:8px;align-items:center;">
          <button type="button" class="btn-outline" id="btn-bulk-all-plus1">전원 으쓱 +1</button>
          <button type="button" class="btn-yellow" id="btn-bulk-save-adjust">점수·코인 일괄 저장</button>
        </div>
      </div>

      ${groups.length > 0 ? `
        <div class="c123-group-bonus-strip">
          <span style="font-size:12px;font-weight:800;color:#6c5c46;white-space:nowrap;">🏆 모둠 보너스 점수:</span>
          ${groups.map((g) => `
            <label class="c123-group-bonus-chip">
              <span>${escapeHtml(g.name)}</span>
              <input type="number" data-grp-special="${g.id}" value="${Number(specialScores[g.id] || 0)}" style="width:54px;padding:2px 5px;border:1px solid #d4cbb9;border-radius:4px;font-weight:800;text-align:center;">
            </label>
          `).join('')}
        </div>
      ` : ''}

      <div class="bulk-table-scroll">
        <table class="bulk-table">
          <thead>
            <tr>
              <th style="width:64px;">번호</th>
              <th>학생</th>
              <th>모둠</th>
              <th>누적 으쓱(+)</th>
              <th>누적 머쓱(-)</th>
              <th>현재 쑥쑥점수</th>
              <th>사이버 코인(🪙)</th>
            </tr>
          </thead>
          <tbody>
            ${students.map((st) => `
              <tr data-adj-row="${st.id}">
                <td><strong>${st.number}</strong></td>
                <td>
                  <div style="display:flex;align-items:center;gap:8px;">
                    <img src="${getStillAvatarUrl(st.avatarId)}" alt="" style="width:28px;height:34px;object-fit:contain;">
                    <strong>${escapeHtml(st.name)}</strong>
                  </div>
                </td>
                <td><span class="c123-group-badge">${escapeHtml(groupMap[st.groupId] || '-')}</span></td>
                <td><input type="number" class="bulk-num-input" data-adj-pos="${st.id}" min="0" value="${st.positive}"></td>
                <td><input type="number" class="bulk-num-input" data-adj-neg="${st.id}" min="0" value="${st.negative}"></td>
                <td><strong class="adj-total-cell" style="color:${st.score < 0 ? 'var(--red-penalty)' : 'var(--blue-score)'};font-size:16px;">${st.score}</strong></td>
                <td><input type="number" class="bulk-num-input" data-adj-coin="${st.id}" min="0" value="${Math.max(0, Math.floor(Number(coinsMap[st.id] || 0)))}"></td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ============================================================
// 4. 점수 이력 · 되돌리기 패널
// ============================================================
function renderHistoryPanel(history) {
  const q = historyQuery.trim().toLowerCase();
  const filtered = history.filter((h) => {
    if (historyFilterKind === 'plus' && !(h.kind === 'score' && h.delta > 0)) return false;
    if (historyFilterKind === 'minus' && !(h.kind === 'score' && h.delta < 0)) return false;
    if (historyFilterKind === 'egg' && h.kind !== 'egg') return false;
    if (historyFilterKind === 'other' && !['adjust', 'reset'].includes(h.kind)) return false;
    if (q) {
      const hay = `${h.reason || ''} ${(h.studentNames || []).join(' ')}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  return `
    <div class="bulk-panel">
      <div class="bulk-toolbar">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <select id="hist-filter-kind" class="c123-select">
            <option value="all" ${historyFilterKind === 'all' ? 'selected' : ''}>전체 유형</option>
            <option value="plus" ${historyFilterKind === 'plus' ? 'selected' : ''}>으쓱 (상점)</option>
            <option value="minus" ${historyFilterKind === 'minus' ? 'selected' : ''}>머쓱 (감점)</option>
            <option value="egg" ${historyFilterKind === 'egg' ? 'selected' : ''}>특별 황금알</option>
            <option value="other" ${historyFilterKind === 'other' ? 'selected' : ''}>직접조정 · 초기화</option>
          </select>
          <input type="search" id="hist-search-input" class="c123-input" value="${escapeAttr(historyQuery)}" placeholder="학생 이름 또는 사유 검색..." style="min-width:220px;">
        </div>
        <span style="font-size:12px;color:#857c6d;font-weight:700;">총 ${filtered.length}건 표시 (최근 순)</span>
      </div>
      <div class="bulk-table-scroll">
        <table class="bulk-table">
          <thead>
            <tr>
              <th style="width:155px;">일시</th>
              <th style="width:92px;">유형</th>
              <th>사유</th>
              <th>대상 학생</th>
              <th style="width:86px;">변동</th>
              <th style="width:110px;">되돌리기</th>
            </tr>
          </thead>
          <tbody>
            ${filtered.length === 0 ? `
              <tr><td colspan="6" style="text-align:center;padding:34px;color:#999;">조건에 맞는 점수 이력이 없습니다.</td></tr>
            ` : filtered.map((h) => {
              const dt = new Date(h.timestamp);
              const timeStr = `${dt.getMonth() + 1}/${dt.getDate()} ${String(dt.getHours()).padStart(2, '0')}:${String(dt.getMinutes()).padStart(2, '0')}`;
              let badgeCls = 'reset';
              let badgeText = '관리';
              let deltaStr = '-';
              if (h.kind === 'score') {
                badgeCls = h.delta > 0 ? 'plus' : 'minus';
                badgeText = h.delta > 0 ? '으쓱' : '머쓱';
                deltaStr = h.delta > 0 ? `+${h.delta}` : `${h.delta}`;
              } else if (h.kind === 'egg') {
                badgeCls = 'egg';
                badgeText = '황금알';
                deltaStr = h.delta > 0 ? `+${h.delta}알` : `${h.delta}알`;
              } else if (h.kind === 'adjust') {
                badgeText = '직접조정';
                deltaStr = `${(h.studentNames || []).length}명`;
              } else if (h.kind === 'reset') {
                badgeText = '초기화';
              }
              const canUndo = !h.reverted && ['score', 'egg', 'adjust'].includes(h.kind);

              return `
                <tr class="history-row ${h.reverted ? 'is-reverted' : ''}">
                  <td style="color:#857c6d;font-size:12px;">${timeStr}</td>
                  <td><span class="history-badge ${badgeCls}">${badgeText}</span></td>
                  <td><strong>${escapeHtml(h.reason)}</strong></td>
                  <td style="max-width:280px;">${escapeHtml((h.studentNames || []).join(', '))}</td>
                  <td><strong>${deltaStr}</strong></td>
                  <td>
                    ${h.reverted
                      ? `<span style="font-size:11px;color:#999;">취소됨</span>`
                      : canUndo
                        ? `<button type="button" class="btn-outline" data-undo-id="${h.id}" style="padding:4px 10px;font-size:12px;">↺ 되돌리기</button>`
                        : `<span style="font-size:11px;color:#bbb;">-</span>`
                    }
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      </div>
    </div>
  `;
}

// ============================================================
// 5. 점수 초기화 패널
// ============================================================
function renderResetPanel(students, growth) {
  return `
    <div class="bulk-panel" style="padding:24px;gap:18px;overflow-y:auto;">
      <div>
        <h3 style="margin:0 0 6px;font-size:17px;">현재 학급 점수 요약</h3>
        <p style="margin:0;font-size:13px;color:#776e60;">
          활성 학생 ${students.length}명 · 학급 황금알 <strong>${growth.eggs}개</strong> · 별길 진행 ${growth.pendingTrail.length}칸 · 누적 으쓱 ${growth.totalPositive} / 머쓱 ${growth.totalNegative}
        </p>
      </div>
      <div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(260px,1fr));gap:14px;">
        <div style="padding:18px;border:1.5px solid #e2ddd0;border-radius:12px;background:#faf9f4;display:flex;flex-direction:column;gap:10px;">
          <h4 style="margin:0;font-size:15px;">1. 전체 학생 개인 점수만 초기화</h4>
          <p style="margin:0;font-size:12.5px;color:#7c7467;line-height:1.5;">
            새 달·새 단원을 시작할 때 모든 학생의 개인 점수를 0점으로 돌립니다. 학급 황금알과 목표는 그대로 유지됩니다.
          </p>
          <button type="button" class="btn-outline" id="btn-panel-reset-students" style="margin-top:auto;">개인 점수만 초기화</button>
        </div>

        <div style="padding:18px;border:1.5px solid #f0c2ca;border-radius:12px;background:#fff7f8;display:flex;flex-direction:column;gap:10px;">
          <h4 style="margin:0;font-size:15px;color:#c12945;">2. 개인 점수 + 학급 황금알 전체 초기화</h4>
          <p style="margin:0;font-size:12.5px;color:#8c5460;line-height:1.5;">
            모든 학생의 개인 점수, 학급 황금알, 별길 진행도를 모두 0으로 초기화합니다. (학생 명단과 목표 설정은 유지됩니다)
          </p>
          <button type="button" class="btn-red" id="btn-panel-reset-all" style="margin-top:auto;">학급 전체 점수 초기화</button>
        </div>
      </div>
    </div>
  `;
}

// ============================================================
// 이벤트 바인딩
// ============================================================
function bindUnifiedMgmtEvents(root, state, students, groups) {
  root.querySelectorAll('[data-bulk-tab]').forEach((btn) => {
    btn.onclick = () => {
      activeTab = btn.dataset.bulkTab;
      renderBulkScoreView(root);
    };
  });

  const cloudBtn = root.querySelector('#btn-mgmt-cloud-cfg');
  if (cloudBtn) {
    cloudBtn.onclick = () => openCloudDriveSettingsModal(() => renderBulkScoreView(root));
  }

  // 1. 학생 명단 탭 이벤트
  if (activeTab === 'roster') {
    const searchInp = root.querySelector('#roster-search-inp');
    if (searchInp) {
      searchInp.oninput = () => {
        rosterSearch = searchInp.value;
        renderBulkScoreView(root);
        const again = root.querySelector('#roster-search-inp');
        if (again) {
          again.focus();
          again.setSelectionRange(again.value.length, again.value.length);
        }
      };
    }

    root.querySelector('#btn-toggle-paste-drawer').onclick = () => {
      showPasteDrawer = !showPasteDrawer;
      if (showPasteDrawer) showTrashDrawer = false;
      renderBulkScoreView(root);
    };
    root.querySelector('#btn-toggle-trash-drawer').onclick = () => {
      showTrashDrawer = !showTrashDrawer;
      if (showTrashDrawer) showPasteDrawer = false;
      renderBulkScoreView(root);
    };

    root.querySelector('#btn-roster-add-new').onclick = () => {
      openStudentEditModal(null, null, () => renderBulkScoreView(root));
    };

    root.querySelectorAll('[data-open-st-modal]').forEach((btn) => {
      btn.onclick = () => openStudentEditModal(btn.dataset.openStModal, null, () => renderBulkScoreView(root));
    });

    root.querySelectorAll('[data-trash-st]').forEach((btn) => {
      btn.onclick = async () => {
        const st = students.find((x) => x.id === btn.dataset.trashSt);
        if (!st) return;
        if (!confirm(`${st.number}번 ${st.name} 학생을 휴지통으로 이동할까요?`)) return;
        await store.update((s) => {
          const target = s.students.find((x) => x.id === st.id);
          if (target) target.trashed = true;
        });
        playSound('confirm');
        showToast({ title: `${st.name} 학생을 휴지통으로 옮겼습니다.` });
      };
    });

    const saveInlineRosterChanges = async ({ showConfirmToast = false } = {}) => {
      await store.update((s) => {
        for (const st of students) {
          const numEl = root.querySelector(`[data-r-num="${st.id}"]`);
          const nameEl = root.querySelector(`[data-r-name="${st.id}"]`);
          const genEl = root.querySelector(`[data-r-gender="${st.id}"]`);
          const grpEl = root.querySelector(`[data-r-group="${st.id}"]`);
          const absEl = root.querySelector(`[data-r-absent="${st.id}"]`);
          if (!numEl || !nameEl) continue;

          const target = s.students.find((x) => x.id === st.id);
          if (!target) continue;
          const nextName = nameEl.value.trim();
          if (nextName) target.name = nextName;
          target.number = Math.max(1, Number(numEl.value) || target.number);
          target.gender = genEl?.value === 'M' ? 'M' : 'F';
          target.absent = Boolean(absEl?.checked);

          const nextGrp = grpEl?.value || null;
          if (target.groupId !== nextGrp) {
            target.groupId = nextGrp;
            if (nextGrp) {
              const used = s.students.filter((x) => !x.trashed && x.groupId === nextGrp && x.id !== target.id).map((x) => x.seatIndex);
              let idx = 0;
              while (used.includes(idx)) idx++;
              target.seatIndex = idx;
            } else {
              target.seatIndex = 0;
            }
          }
        }
      });
      if (showConfirmToast) {
        playSound('confirm');
        showToast({ title: '학생 명단 변경사항을 저장했습니다!', tone: 'plus' });
      }
    };

    root.querySelector('#btn-roster-save-inline').onclick = () => saveInlineRosterChanges({ showConfirmToast: true });

    // 번호·이름·성별·소속 모둠·출결 인라인 값 변경 시 즉시 자동 저장하여 탭 전환·새로고침 시에도 유실 방지
    root.querySelectorAll('[data-r-num], [data-r-name], [data-r-gender], [data-r-group], [data-r-absent]').forEach((el) => {
      el.onchange = () => saveInlineRosterChanges({ showConfirmToast: false });
    });

    const pasteAreaEl = root.querySelector('#paste-roster-area');
    if (pasteAreaEl) {
      pasteAreaEl.addEventListener('keydown', (e) => {
        if (e.key === 'Tab' && !e.isComposing) {
          e.preventDefault();
          const start = pasteAreaEl.selectionStart ?? pasteAreaEl.value.length;
          const end = pasteAreaEl.selectionEnd ?? pasteAreaEl.value.length;
          pasteAreaEl.value = pasteAreaEl.value.slice(0, start) + '\t' + pasteAreaEl.value.slice(end);
          pasteAreaEl.selectionStart = pasteAreaEl.selectionEnd = start + 1;
        }
      });
    }

    // 1열 체크박스 선택 및 일괄 작업 이벤트
    const q = rosterSearch.trim().toLowerCase();
    const filteredList = q
      ? students.filter((s) => `${s.number} ${s.name}`.toLowerCase().includes(q))
      : students;
    const chkAll = root.querySelector('#roster-chk-all');
    if (chkAll) {
      const someChecked = filteredList.some((s) => selectedRosterIds.has(s.id));
      const everyChecked = filteredList.length > 0 && filteredList.every((s) => selectedRosterIds.has(s.id));
      chkAll.indeterminate = someChecked && !everyChecked;
      chkAll.onchange = () => {
        if (chkAll.checked) {
          filteredList.forEach((s) => selectedRosterIds.add(s.id));
        } else {
          filteredList.forEach((s) => selectedRosterIds.delete(s.id));
        }
        renderBulkScoreView(root);
      };
    }

    const rowChks = [...root.querySelectorAll('[data-roster-chk]')];
    rowChks.forEach((chk) => {
      chk.onclick = (e) => {
        const id = chk.dataset.rosterChk;
        const idx = Number(chk.dataset.rosterIdx);
        if (e.shiftKey && lastClickedRosterIdx >= 0 && Number.isFinite(idx)) {
          const [lo, hi] = [Math.min(lastClickedRosterIdx, idx), Math.max(lastClickedRosterIdx, idx)];
          for (let i = lo; i <= hi; i++) {
            const targetId = filteredList[i]?.id;
            if (!targetId) continue;
            if (chk.checked) selectedRosterIds.add(targetId);
            else selectedRosterIds.delete(targetId);
          }
        } else {
          if (chk.checked) selectedRosterIds.add(id);
          else selectedRosterIds.delete(id);
        }
        lastClickedRosterIdx = idx;
        renderBulkScoreView(root);
      };
    });

    const selClearBtn = root.querySelector('#btn-roster-sel-clear');
    if (selClearBtn) {
      selClearBtn.onclick = () => {
        selectedRosterIds.clear();
        renderBulkScoreView(root);
      };
    }

    const batchGroupBtn = root.querySelector('#btn-roster-batch-group');
    if (batchGroupBtn) {
      batchGroupBtn.onclick = async () => {
        const val = root.querySelector('#roster-batch-group')?.value || '__UNASSIGN__';
        const nextGrp = val === '__UNASSIGN__' ? null : val;
        const ids = Array.from(selectedRosterIds);
        await store.update((s) => {
          for (const id of ids) {
            const target = s.students.find((x) => x.id === id && !x.trashed);
            if (!target || target.groupId === nextGrp) continue;
            target.groupId = nextGrp;
            if (nextGrp) {
              const used = s.students.filter((x) => !x.trashed && x.groupId === nextGrp && x.id !== target.id).map((x) => x.seatIndex);
              let idx = 0;
              while (used.includes(idx)) idx++;
              target.seatIndex = idx;
            } else {
              target.seatIndex = 0;
            }
          }
        });
        playSound('confirm');
        showToast({ title: `선택한 ${ids.length}명의 소속 모둠을 변경했습니다.`, tone: 'plus' });
      };
    }

    root.querySelectorAll('[data-roster-batch-gender]').forEach((btn) => {
      btn.onclick = async () => {
        const g = btn.dataset.rosterBatchGender === 'M' ? 'M' : 'F';
        const ids = Array.from(selectedRosterIds);
        await store.update((s) => {
          for (const id of ids) {
            const target = s.students.find((x) => x.id === id && !x.trashed);
            if (target) target.gender = g;
          }
        });
        playSound('confirm');
        showToast({ title: `선택한 ${ids.length}명의 성별을 ${g === 'M' ? '남자' : '여자'}로 변경했습니다.`, tone: 'plus' });
      };
    });

    root.querySelectorAll('[data-roster-batch-absent]').forEach((btn) => {
      btn.onclick = async () => {
        const isAbs = btn.dataset.rosterBatchAbsent === 'true';
        const ids = Array.from(selectedRosterIds);
        await store.update((s) => {
          for (const id of ids) {
            const target = s.students.find((x) => x.id === id && !x.trashed);
            if (target) target.absent = isAbs;
          }
        });
        playSound('confirm');
        showToast({ title: `선택한 ${ids.length}명을 ${isAbs ? '결석' : '출석'} 처리했습니다.`, tone: 'plus' });
      };
    });

    const batchScoreBtn = root.querySelector('#btn-roster-batch-score');
    if (batchScoreBtn) {
      batchScoreBtn.onclick = () => {
        const ids = Array.from(selectedRosterIds);
        if (ids.length === 0) return;
        openScoreComposer({
          studentIds: ids,
          initialType: 'positive',
          onApplied: () => renderBulkScoreView(root),
        });
      };
    }

    const batchTrashBtn = root.querySelector('#btn-roster-batch-trash');
    if (batchTrashBtn) {
      batchTrashBtn.onclick = async () => {
        const ids = Array.from(selectedRosterIds);
        if (ids.length === 0) return;
        if (!confirm(`선택한 학생 ${ids.length}명을 휴지통으로 이동할까요?`)) return;
        await store.update((s) => {
          for (const id of ids) {
            const target = s.students.find((x) => x.id === id);
            if (target) target.trashed = true;
          }
        });
        selectedRosterIds.clear();
        playSound('confirm');
        showToast({ title: `${ids.length}명을 휴지통으로 이동했습니다.` });
      };
    }

    const handlePaste = async (replaceAll) => {
      const area = root.querySelector('#paste-roster-area');
      const lines = (area?.value || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length === 0) {
        showToast({ title: '붙여넣을 명단을 입력해 주세요.', tone: 'minus' });
        return;
      }
      if (replaceAll && !confirm(`기존 학생 명단을 모두 교체하고 ${lines.length}명을 새로 등록할까요?`)) return;

      await store.update((s) => {
        if (replaceAll) s.students = [];
        let autoNum = Math.max(0, ...s.students.filter((x) => !x.trashed).map((x) => x.number)) + 1;
        let idxOffset = s.students.length;

        for (const line of lines) {
          const cols = line.split(/[\t,]+/).map((c) => c.trim()).filter(Boolean);
          if (cols.length === 0 || /^(번호|no|이름|성명)$/i.test(cols[0])) continue;

          let num = autoNum;
          let name = cols[0];
          let gender = 'F';
          let groupName = '';

          if (/^\d+$/.test(cols[0]) && cols[1]) {
            num = Number(cols[0]);
            name = cols[1];
            if (cols[2]) {
              if (/남|m/i.test(cols[2])) gender = 'M';
              else if (/여|f/i.test(cols[2])) gender = 'F';
              else groupName = cols[2];
            }
            if (cols[3]) groupName = cols[3];
          } else {
            if (cols[1] && /남|m/i.test(cols[1])) gender = 'M';
            else if (cols[1] && !/여|f/i.test(cols[1])) groupName = cols[1];
          }
          autoNum = Math.max(autoNum + 1, num + 1);

          let group = groupName ? s.groups.find((g) => g.name === groupName) : null;
          if (groupName && !group) {
            group = { id: uid('grp'), name: groupName, order: s.groups.length };
            s.groups.push(group);
          }
          if (!group && s.groups.length > 0) {
            group = s.groups[Math.floor(idxOffset / 4) % s.groups.length];
          }

          const usedSeats = group
            ? s.students.filter((x) => !x.trashed && x.groupId === group.id).map((x) => x.seatIndex)
            : [];
          let seatIndex = 0;
          while (usedSeats.includes(seatIndex)) seatIndex++;

          s.students.push({
            id: uid('st'),
            number: num,
            name,
            gender,
            avatarId: (idxOffset % 70) + 1,
            groupId: group ? group.id : null,
            seatIndex,
            positive: 0,
            negative: 0,
            score: 0,
            absent: false,
            trashed: false,
            loginId: `s${String(num).padStart(2, '0')}`,
            loginPw: '1234',
            loginEnabled: true,
          });
          idxOffset++;
        }
      });
      showPasteDrawer = false;
      playSound('confirm');
      showToast({ title: '명단 일괄 등록이 완료되었습니다!', tone: 'plus' });
    };

    const pasteAppend = root.querySelector('#btn-paste-append');
    const pasteReplace = root.querySelector('#btn-paste-replace');
    if (pasteAppend) pasteAppend.onclick = () => handlePaste(false);
    if (pasteReplace) pasteReplace.onclick = () => handlePaste(true);

    root.querySelectorAll('[data-restore-st]').forEach((b) => {
      b.onclick = async () => {
        await store.update((s) => {
          const st = s.students.find((x) => x.id === b.dataset.restoreSt);
          if (!st) return;
          st.trashed = false;
          if (st.groupId) {
            const used = s.students.filter((x) => !x.trashed && x.id !== st.id && x.groupId === st.groupId).map((x) => x.seatIndex);
            if (used.includes(st.seatIndex)) {
              let i = 0;
              while (used.includes(i)) i++;
              st.seatIndex = i;
            }
          }
        });
        playSound('confirm');
      };
    });

    root.querySelectorAll('[data-purge-st]').forEach((b) => {
      b.onclick = async () => {
        if (!confirm('이 학생을 영구 삭제할까요? 되돌릴 수 없습니다.')) return;
        await store.update((s) => {
          s.students = s.students.filter((x) => x.id !== b.dataset.purgeSt);
        });
        playSound('confirm');
      };
    });
  }

  // 2. 학생 계정 관리 탭 이벤트
  if (activeTab === 'accounts') {
    root.querySelector('#btn-mgmt-copy-url').onclick = async () => {
      const url = root.querySelector('#mgmt-student-url-inp')?.value || '';
      try {
        await navigator.clipboard.writeText(url);
        showToast({ title: '학생 접속 링크를 복사했습니다!', tone: 'plus' });
      } catch {
        root.querySelector('#mgmt-student-url-inp')?.select();
      }
    };

    root.querySelector('#btn-mgmt-copy-sheet').onclick = async () => {
      const url = root.querySelector('#mgmt-student-url-inp')?.value || '';
      const rows = students.map((st) => `${st.number}번\t${st.name}\tID: ${st.loginId}\tPW: ${st.loginPw}`);
      const text = `[${state.classInfo?.name || '우리 반'} 학생 접속 안내]\n접속 주소: ${url}\n\n` + rows.join('\n');
      try {
        await navigator.clipboard.writeText(text);
        showToast({ title: '접속 주소와 학생 계정 안내표를 복사했습니다!', tone: 'plus' });
      } catch {
        prompt('아래 안내표를 복사하세요:', text);
      }
    };

    root.querySelector('#btn-acc-auto-num').onclick = async () => {
      if (!confirm('모든 학생 아이디를 s01, s02... 형태로, 비밀번호를 1234로 일괄 설정할까요?')) return;
      await store.update((s) => {
        s.students.filter((x) => !x.trashed).forEach((st) => {
          st.loginId = `s${String(st.number).padStart(2, '0')}`;
          st.loginPw = '1234';
          st.loginEnabled = true;
        });
      });
      playSound('confirm');
      showToast({ title: '번호별 계정을 일괄 생성했습니다.', tone: 'plus' });
    };

    root.querySelector('#btn-acc-rand-pw').onclick = async () => {
      if (!confirm('모든 학생의 비밀번호를 4자리 무작위 숫자로 새로 생성할까요?')) return;
      await store.update((s) => {
        s.students.filter((x) => !x.trashed).forEach((st) => {
          st.loginPw = String(1000 + Math.floor(Math.random() * 9000));
        });
      });
      playSound('confirm');
      showToast({ title: '4자리 랜덤 비밀번호를 생성했습니다.', tone: 'plus' });
    };

    root.querySelector('#btn-acc-allow-all').onclick = async () => {
      await store.update((s) => {
        s.students.filter((x) => !x.trashed).forEach((st) => { st.loginEnabled = true; });
      });
      playSound('confirm');
      showToast({ title: '전체 학생 로그인을 허용했습니다.', tone: 'plus' });
    };

    root.querySelector('#btn-acc-block-all').onclick = async () => {
      if (!confirm('모든 학생의 대시보드 로그인을 일시 차단할까요?')) return;
      await store.update((s) => {
        s.students.filter((x) => !x.trashed).forEach((st) => { st.loginEnabled = false; });
      });
      playSound('confirm');
      showToast({ title: '전체 학생 로그인을 차단했습니다.' });
    };

    root.querySelector('#btn-acc-save-all').onclick = async () => {
      const updates = [];
      const seen = new Set();
      for (const st of students) {
        const idVal = String(root.querySelector(`[data-acc-id="${st.id}"]`)?.value || '').trim();
        const pwVal = String(root.querySelector(`[data-acc-pw="${st.id}"]`)?.value || '').trim();
        const enVal = Boolean(root.querySelector(`[data-acc-en="${st.id}"]`)?.checked);
        if (!idVal) {
          showToast({ title: `${st.number}번 ${st.name}의 아이디를 입력해 주세요.`, tone: 'minus' });
          return;
        }
        const key = idVal.toLowerCase();
        if (seen.has(key)) {
          showToast({ title: `중복된 아이디가 있습니다: ${idVal}`, tone: 'minus' });
          return;
        }
        seen.add(key);
        updates.push({ id: st.id, loginId: idVal, loginPw: pwVal || '1234', loginEnabled: enVal });
      }
      await store.update((s) => {
        for (const u of updates) {
          const target = s.students.find((x) => x.id === u.id);
          if (target) {
            target.loginId = u.loginId;
            target.loginPw = u.loginPw;
            target.loginEnabled = u.loginEnabled;
          }
        }
      });
      playSound('confirm');
      showToast({ title: '학생 계정 설정을 일괄 저장했습니다!', tone: 'plus' });
    };
  }

  // 3. 점수 · 카드 · 코인 관리 탭 이벤트
  if (activeTab === 'adjust') {
    root.querySelector('#btn-mgmt-score-cards').onclick = () => openScoreCardManagerModal('pos');

    const grpModeSel = root.querySelector('#mgmt-group-score-mode');
    if (grpModeSel) {
      grpModeSel.onchange = async () => {
        await store.update((s) => {
          if (!s.wbScoreboard) s.wbScoreboard = {};
          s.wbScoreboard.baseGroupMode = grpModeSel.value === 'avg' ? 'avg' : 'sum';
        });
        playSound('confirm');
      };
    }

    root.querySelectorAll('[data-adj-row]').forEach((tr) => {
      const posInp = tr.querySelector('[data-adj-pos]');
      const negInp = tr.querySelector('[data-adj-neg]');
      const totalEl = tr.querySelector('.adj-total-cell');
      const sync = () => {
        const score = (Number(posInp.value) || 0) - (Number(negInp.value) || 0);
        totalEl.textContent = score;
        totalEl.style.color = score < 0 ? 'var(--red-penalty)' : 'var(--blue-score)';
      };
      posInp.oninput = sync;
      negInp.oninput = sync;
    });

    root.querySelector('#btn-bulk-all-plus1').onclick = () => {
      root.querySelectorAll('[data-adj-pos]').forEach((inp) => {
        inp.value = (Number(inp.value) || 0) + 1;
        inp.dispatchEvent(new Event('input'));
      });
    };

    root.querySelector('#btn-bulk-save-adjust').onclick = async () => {
      const reason = root.querySelector('#bulk-adjust-reason')?.value.trim() || '교사 직접 점수 조정';
      const rows = students.map((st) => ({
        studentId: st.id,
        positive: Number(root.querySelector(`[data-adj-pos="${st.id}"]`)?.value) || 0,
        negative: Number(root.querySelector(`[data-adj-neg="${st.id}"]`)?.value) || 0,
      }));
      const changedScore = await applyDirectAdjustments(rows, reason);

      let metaChanged = false;
      await store.update((s) => {
        if (!s.cyberRoom) s.cyberRoom = { coins: {} };
        if (!s.cyberRoom.coins) s.cyberRoom.coins = {};
        for (const st of students) {
          const cEl = root.querySelector(`[data-adj-coin="${st.id}"]`);
          if (!cEl) continue;
          const nextCoin = Math.max(0, Math.floor(Number(cEl.value) || 0));
          const prevCoin = Math.max(0, Math.floor(Number(s.cyberRoom.coins[st.id] || 0)));
          if (nextCoin !== prevCoin) {
            s.cyberRoom.coins[st.id] = nextCoin;
            metaChanged = true;
          }
        }
        if (!s.wbScoreboard) s.wbScoreboard = { specialGroupScores: {} };
        if (!s.wbScoreboard.specialGroupScores) s.wbScoreboard.specialGroupScores = {};
        for (const g of groups) {
          const gEl = root.querySelector(`[data-grp-special="${g.id}"]`);
          if (!gEl) continue;
          const nextSp = Math.trunc(Number(gEl.value) || 0);
          const prevSp = Math.trunc(Number(s.wbScoreboard.specialGroupScores[g.id] || 0));
          if (nextSp !== prevSp) {
            s.wbScoreboard.specialGroupScores[g.id] = nextSp;
            metaChanged = true;
          }
        }
      });

      if (changedScore > 0 || metaChanged) {
        playSound('confirm');
        showToast({ title: '점수 · 모둠 보너스 · 코인 변경사항을 일괄 저장했습니다!', tone: 'plus' });
      } else {
        showToast({ title: '변경된 항목이 없습니다.' });
      }
    };
  }

  // 4. 점수 이력 탭 이벤트
  if (activeTab === 'history') {
    const sel = root.querySelector('#hist-filter-kind');
    if (sel) {
      sel.onchange = () => {
        historyFilterKind = sel.value;
        renderBulkScoreView(root);
      };
    }
    const srch = root.querySelector('#hist-search-input');
    if (srch) {
      srch.oninput = () => {
        historyQuery = srch.value;
        renderBulkScoreView(root);
        const again = root.querySelector('#hist-search-input');
        if (again) {
          again.focus();
          again.setSelectionRange(again.value.length, again.value.length);
        }
      };
    }
    root.querySelectorAll('[data-undo-id]').forEach((btn) => {
      btn.onclick = async () => {
        if (!confirm('이 점수 기록을 되돌릴까요? 학생 점수와 별길/황금알이 함께 복구됩니다.')) return;
        const res = await undoHistoryEntry(btn.dataset.undoId);
        if (res?.ok) {
          playSound('confirm');
          showToast({ title: res.message, tone: 'plus' });
        }
      };
    });
  }

  // 5. 초기화 탭 이벤트
  if (activeTab === 'reset') {
    root.querySelector('#btn-panel-reset-students').onclick = async () => {
      if (!confirm('전체 학생의 개인 점수를 0점으로 초기화할까요?')) return;
      await resetScores({ scope: 'all-students' });
      playSound('confirm');
      showToast({ title: '전체 학생 개인 점수를 초기화했습니다.' });
    };
    root.querySelector('#btn-panel-reset-all').onclick = async () => {
      if (!confirm('정말로 개인 점수와 학급 황금알·별길을 모두 0으로 초기화할까요?')) return;
      await resetScores({ scope: 'all-with-eggs' });
      playSound('confirm');
      showToast({ title: '학급 전체 점수와 황금알을 초기화했습니다.' });
    };
  }
}
