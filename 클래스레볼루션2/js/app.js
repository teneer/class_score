// 앱 엔트리포인트 — 초기화, 모드 전환, 설정/백업/복원, 파이어스토어 실시간 동기화, 외부 만능칠판(만능칠판7) 연결

import { store } from './store.js';
import { setSoundEnabled, playSound } from './audio.js';
import { setActiveModeProvider, openScoreCardManagerModal, presentOutcome, showToast } from './effects.js';
import { renderStudentsView, setStudentsNavigator, setStudentsSubView } from './views/students.js';
import { renderGrowthView } from './views/growth.js';
import { renderChecklistView } from './views/checklist.js';
import { renderPickerView, renderTimerView, setPickerSubTool } from './views/tools.js';
import { renderBulkScoreView, setBulkScoreTab } from './views/bulk-score.js';
import { renderAssignmentsView, initTeacherCloudAutoConnect, openCloudDriveSettingsModal } from './views/assignments.js';
import { renderCyberView } from './views/cyber.js';
import { isCloudConnected, isCloudReadyForPush, syncTeacherStateToCloud, markLocalTeacherMutation } from './cloud-sync.js';
import { openExternalWhiteboard, initWhiteboardScoreBridge } from './whiteboard-bridge.js';

const LAST_MODE_STORAGE_KEY = 'class123_last_mode';

const VIEW_CONTAINERS = {
  students: () => document.getElementById('view-students'),
  seats: () => document.getElementById('view-students'),
  growth: () => document.getElementById('view-growth'),
  checklist: () => document.getElementById('view-checklist'),
  picker: () => document.getElementById('view-picker'),
  timer: () => document.getElementById('view-timer'),
  bulk: () => document.getElementById('view-bulk'),
  assignments: () => document.getElementById('view-assignments'),
  cyber: () => document.getElementById('view-cyber'),
};

function readInitialMode() {
  try {
    const saved = localStorage.getItem(LAST_MODE_STORAGE_KEY);
    if (saved && VIEW_CONTAINERS[saved]) return saved;
  } catch (_) {}
  return 'students';
}

let currentMode = readInitialMode();
if (currentMode === 'seats') setStudentsSubView('seats');

function switchMode(mode, options = {}) {
  if (mode === 'whiteboard') {
    openExternalWhiteboard();
    return;
  }
  if (!VIEW_CONTAINERS[mode]) return;
  currentMode = mode;
  try {
    localStorage.setItem(LAST_MODE_STORAGE_KEY, mode);
  } catch (_) {}

  if (mode === 'students') {
    setStudentsSubView('list');
  } else if (mode === 'seats') {
    setStudentsSubView('seats');
  }
  if (mode === 'picker' && options.subTool) {
    setPickerSubTool(options.subTool);
  }
  if (mode === 'bulk' && options.tab) {
    setBulkScoreTab(options.tab);
  }

  const activeContainerId = VIEW_CONTAINERS[mode]()?.id;
  document.querySelectorAll('.mode-view').forEach((el) => {
    el.classList.toggle('is-active', el.id === activeContainerId);
  });

  document.querySelectorAll('.rail-btn[data-mode]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.mode === mode);
  });

  renderChrome();
  renderCurrentView();
}

function renderChrome() {
  const state = store.getState();
  const soundOn = state.classInfo.soundEnabled !== false;
  setSoundEnabled(soundOn);
  const soundBtn = document.getElementById('btn-sound');
  if (soundBtn) soundBtn.setAttribute('aria-pressed', String(soundOn));
}

function renderCurrentView() {
  const container = VIEW_CONTAINERS[currentMode]?.();
  if (!container) return;

  if (currentMode === 'students' || currentMode === 'seats') renderStudentsView(container);
  else if (currentMode === 'growth') renderGrowthView(container);
  else if (currentMode === 'checklist') renderChecklistView(container);
  else if (currentMode === 'picker') renderPickerView(container);
  else if (currentMode === 'timer') renderTimerView(container);
  else if (currentMode === 'bulk') renderBulkScoreView(container);
  else if (currentMode === 'assignments') renderAssignmentsView(container);
  else if (currentMode === 'cyber') renderCyberView(container);
}

function triggerBackupDownload(filenamePrefix = 'class123-backup') {
  const json = store.exportBackupJson();
  const blob = new Blob([json], { type: 'application/json' });
  const a = document.createElement('a');
  const stamp = new Date().toISOString().slice(0, 10);
  a.href = URL.createObjectURL(blob);
  a.download = `${filenamePrefix}-${stamp}.json`;
  a.click();
  URL.revokeObjectURL(a.href);
  showToast({ title: 'JSON 백업 파일을 다운로드했습니다.', tone: 'plus' });
}

/** 오프라인 상태 알림 배너 표시/숨김 */
function ensureOfflineBanner() {
  let banner = document.getElementById('offline-status-banner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'offline-status-banner';
    banner.className = 'offline-status-banner';
    banner.setAttribute('role', 'status');
    banner.hidden = true;
    banner.innerHTML = `
      <span class="offline-banner-text">
        📡 <strong>오프라인 상태</strong> — 변경사항이 이 기기에만 임시 저장 중입니다. 온라인 재연결 시 서버와 다르면 백업 안내가 표시됩니다.
      </span>
      <button type="button" class="offline-banner-btn" id="btn-offline-quick-backup">💾 JSON 백업</button>
    `;
    document.body.appendChild(banner);
    banner.querySelector('#btn-offline-quick-backup').onclick = () => triggerBackupDownload('class123-offline-backup');
  }
  return banner;
}

function setOfflineBannerVisible(isOffline) {
  const banner = ensureOfflineBanner();
  banner.hidden = !isOffline;
}

function openSettingsDialog() {
  const dialog = document.getElementById('settings-dialog');
  const form = document.getElementById('settings-form');
  if (!dialog || !form) return;

  const info = store.getState().classInfo;
  form.elements.className.value = info.name || '';
  form.elements.motto.value = info.motto || '';
  form.elements.starsPerEgg.value = info.starsPerEgg || 10;
  form.elements.soundEnabled.value = String(info.soundEnabled !== false);
  dialog.hidden = false;
}

function closeSettingsDialog() {
  const dialog = document.getElementById('settings-dialog');
  if (dialog) dialog.hidden = true;
}

async function bootstrap() {
  await store.init();
  setActiveModeProvider(() => currentMode);
  setStudentsNavigator((mode, opts) => switchMode(mode, opts));

  // 학생 태블릿에서 온 셀프 퀘스트 체크 실시간 반영
  window.addEventListener('class123:remote-selfchecks', async (ev) => {
    const entries = ev.detail || {};
    await store.update((s) => {
      for (const sc of s.selfChecks || []) {
        const map = entries[sc.id];
        if (!map) continue;
        if (!sc.entries) sc.entries = {};
        for (const [stId, val] of Object.entries(map)) {
          sc.entries[stId] = val;
        }
      }
    }, null, { systemSync: true });
  });

  // 상태 변경 구독 (파이어스토어 초기 핸드셰이크 완료 후 실제 교사 편집 시에만 실시간 동기화 — 원격 반영·시스템 동기화 루프 완전 차단)
  let cloudSyncDebounce = null;
  let pendingCloudFlush = false;
  const flushCloudSyncNow = () => {
    if (!pendingCloudFlush || !isCloudReadyForPush() || store.isApplyingCloud || store.isSystemSyncing) return;
    clearTimeout(cloudSyncDebounce);
    cloudSyncDebounce = null;
    pendingCloudFlush = false;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      store.markEditedWhileOffline().catch(() => {});
      setOfflineBannerVisible(true);
      return;
    }
    syncTeacherStateToCloud(store.getState())
      .then((res) => {
        if (res) {
          store.markCloudSynced(res.classId, res.rev, res.updatedAt).catch(() => {});
          setOfflineBannerVisible(false);
        }
      })
      .catch((err) => {
        console.warn('[CR2 Cloud] sync failed:', err);
        store.markEditedWhileOffline().catch(() => {});
        setOfflineBannerVisible(true);
      });
  };

  store.subscribe(() => {
    renderChrome();
    renderCurrentView();
    if (!store.isApplyingCloud && !store.isSystemSyncing) {
      const latest = store.getState();
      markLocalTeacherMutation(latest?.updatedAt || Date.now());
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        store.markEditedWhileOffline().catch(() => {});
        setOfflineBannerVisible(true);
        return;
      }
      if (isCloudReadyForPush()) {
        pendingCloudFlush = true;
        clearTimeout(cloudSyncDebounce);
        cloudSyncDebounce = setTimeout(flushCloudSyncNow, 300);
      }
    }
  });

  window.addEventListener('offline', () => {
    setOfflineBannerVisible(true);
    showToast({ title: '📡 오프라인 상태입니다. 변경사항은 이 기기에 임시 저장됩니다.', tone: 'minus' });
  });
  window.addEventListener('online', () => {
    setOfflineBannerVisible(false);
    showToast({ title: '🌐 온라인에 다시 연결되었습니다. 서버와 동기화를 확인합니다...', tone: 'plus' });
    initTeacherCloudAutoConnect();
  });
  window.addEventListener('class123:cloud-offline', (ev) => {
    setOfflineBannerVisible(Boolean(ev.detail?.offline));
  });
  window.addEventListener('class123:trigger-json-backup', (ev) => {
    triggerBackupDownload(ev.detail?.prefix || 'class123-offline-backup');
  });
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    setOfflineBannerVisible(true);
  }

  window.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flushCloudSyncNow();
  });
  window.addEventListener('pagehide', flushCloudSyncNow);

  // 만능칠판7 내장 학급온도계 ↔ 클래스레볼루션2 황금알·모둠점수 양방향 실시간 연동 초기화
  await initWhiteboardScoreBridge();

  // 저장된 파이어스토어 서버 연결이 있으면 백그라운드 자동 복원
  initTeacherCloudAutoConnect();

  // 다른 탭에서 온 실시간 동기화 이벤트
  store.onRemoteSync((ev) => {
    if (ev.kind === 'restored') {
      showToast({ title: '학급 데이터가 동기화되었습니다.' });
    } else if (ev.kind === 'score' || ev.kind === 'egg') {
      presentOutcome(ev);
    }
  });

  // 좌측 사이드바 바인딩
  document.querySelectorAll('.rail-btn[data-mode]').forEach((btn) => {
    btn.onclick = () => {
      if (btn.dataset.mode === 'picker') setPickerSubTool('hub');
      switchMode(btn.dataset.mode);
    };
  });

  // 외부 만능칠판(class_score/만능칠판7) 바로 열기 버튼
  const extWbBtn = document.getElementById('btn-open-ext-whiteboard');
  if (extWbBtn) {
    extWbBtn.onclick = () => openExternalWhiteboard();
  }

  const railSettingsBtn = document.getElementById('btn-rail-settings');
  if (railSettingsBtn) railSettingsBtn.onclick = openSettingsDialog;
  window.addEventListener('class123:open-class-settings', openSettingsDialog);
  window.addEventListener('class123:navigate', (ev) => {
    if (ev.detail?.mode) switchMode(ev.detail.mode, ev.detail.options || {});
  });

  const openRosterFromSettingsBtn = document.getElementById('btn-settings-open-roster');
  if (openRosterFromSettingsBtn) {
    openRosterFromSettingsBtn.onclick = () => {
      closeSettingsDialog();
      switchMode('bulk', { tab: 'roster' });
    };
  }
  const openCardsFromSettingsBtn = document.getElementById('btn-settings-open-cards');
  if (openCardsFromSettingsBtn) {
    openCardsFromSettingsBtn.onclick = () => {
      closeSettingsDialog();
      openScoreCardManagerModal('pos');
    };
  }
  const openCloudFromSettingsBtn = document.getElementById('btn-settings-open-cloud');
  if (openCloudFromSettingsBtn) {
    openCloudFromSettingsBtn.onclick = () => {
      closeSettingsDialog();
      openCloudDriveSettingsModal(() => renderCurrentView());
    };
  }

  // 소리 토글
  document.getElementById('btn-sound').onclick = async () => {
    const next = !(store.getState().classInfo.soundEnabled !== false);
    await store.update((s) => { s.classInfo.soundEnabled = next; });
    showToast({ title: next ? '🔊 효과음을 켰습니다.' : '🔇 효과음을 껐습니다.' });
  };

  // 깜깜이(화면 가리기 커튼)
  const curtain = document.getElementById('screen-curtain');
  const curtainBtn = document.getElementById('btn-curtain');
  const curtainOffBtn = document.getElementById('btn-curtain-off');
  const syncCurtainSpot = () => {
    if (!curtainBtn || !curtainOffBtn) return;
    const r = curtainBtn.getBoundingClientRect();
    if (r.width > 0 && r.height > 0) {
      curtainOffBtn.style.left = `${Math.round(r.left + r.width / 2)}px`;
      curtainOffBtn.style.top = `${Math.round(r.top + r.height / 2)}px`;
    }
  };
  const toggleCurtain = (show) => {
    if (show) syncCurtainSpot();
    curtain.hidden = !show;
    curtainBtn.setAttribute('aria-pressed', String(show));
  };
  curtainBtn.onclick = () => toggleCurtain(curtain.hidden);
  curtainOffBtn.onclick = () => toggleCurtain(false);
  window.addEventListener('resize', () => {
    if (!curtain.hidden) syncCurtainSpot();
  });

  // 백업 / 복원 (설정 모달 내부)
  const fileInput = document.getElementById('restore-file-input');
  const backupBtn = document.getElementById('btn-settings-backup');
  if (backupBtn) backupBtn.onclick = triggerBackupDownload;
  const restoreBtn = document.getElementById('btn-settings-restore');
  if (restoreBtn) restoreBtn.onclick = () => fileInput.click();

  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      await store.importBackupJson(text);
      playSound('restoreDone');
      showToast({ title: '백업 파일 복원이 완료되었습니다!', tone: 'plus' });
      closeSettingsDialog();
    } catch (err) {
      showToast({ title: '복원 실패', detail: err.message, tone: 'minus' });
    }
  };

  // 샘플 데이터 초기화
  document.getElementById('btn-reset-demo').onclick = async () => {
    if (!confirm('현재 데이터를 모두 지우고 기본 샘플 학급 데이터로 되돌릴까요?')) return;
    await store.resetToDemo();
    showToast({ title: '기본 샘플 데이터로 초기화했습니다.' });
    closeSettingsDialog();
  };

  // 설정 저장
  const settingsDialog = document.getElementById('settings-dialog');
  settingsDialog.onclick = (e) => { if (e.target === settingsDialog) closeSettingsDialog(); };
  settingsDialog.querySelectorAll('[data-close-dialog]').forEach((b) => {
    b.onclick = closeSettingsDialog;
  });
  document.getElementById('settings-form').onsubmit = async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    await store.update((s) => {
      s.classInfo.name = String(fd.get('className') || '우리 반').trim();
      s.classInfo.motto = String(fd.get('motto') || '').trim();
      s.classInfo.starsPerEgg = Math.max(5, Math.min(30, Number(fd.get('starsPerEgg')) || 10));
      s.classInfo.soundEnabled = fd.get('soundEnabled') === 'true';
    });
    closeSettingsDialog();
    showToast({ title: '학급 설정을 저장했습니다.', tone: 'plus' });
  };

  // 원격 학생 사이버지식정보방 세션 및 코인 차감 수신 반영
  window.addEventListener('class123:remote-cyber', async (ev) => {
    const sessions = ev.detail || {};
    await store.update((s) => {
      if (!s.cyberRoom) return;
      if (!s.cyberRoom.activeSessions) s.cyberRoom.activeSessions = {};
      if (!s.cyberRoom.coins) s.cyberRoom.coins = {};
      for (const [sid, info] of Object.entries(sessions)) {
        if (info.active) {
          s.cyberRoom.activeSessions[sid] = {
            siteId: info.siteId || '',
            siteTitle: info.siteTitle || '',
            startedAt: info.startedAt || Date.now(),
            lastPingAt: info.updatedAt || Date.now(),
          };
        } else {
          delete s.cyberRoom.activeSessions[sid];
        }
        if (typeof info.coinsAfter === 'number' && Number.isFinite(info.coinsAfter)) {
          s.cyberRoom.coins[sid] = Math.max(0, Math.floor(info.coinsAfter));
        }
      }
    }, null, { systemSync: true });
  });

  // 모달 드래그 바깥 클릭 오동작 방지
  let modalPointerDownOnBackdrop = false;
  document.addEventListener('pointerdown', (e) => {
    modalPointerDownOnBackdrop = Boolean(e.target && e.target.classList && e.target.classList.contains('modal-backdrop'));
  }, true);
  document.addEventListener('click', (e) => {
    if (e.target && e.target.classList && e.target.classList.contains('modal-backdrop') && !modalPointerDownOnBackdrop) {
      e.stopImmediatePropagation();
    }
    modalPointerDownOnBackdrop = false;
  }, true);

  renderChrome();
  switchMode(currentMode);
}

bootstrap();
