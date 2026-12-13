import {wireTooltips} from '../js/tooltips.js?v=score-slots-1';
import {createPursuitMonitor,schoolDay,pursuitScore} from './class-activities.js?v=pursuit-alert-1';
import {fieldConflictOptions,scoreDeltaBasis,scorePatch} from '../js/score-conflicts.js';
import {freshGoals,readGoals,changeGoals,reconcileGoals,completeReachedAutomaticGoals,nextClassGoal,nextTeamGoal} from './goal-model.js?v=goal-table-1';
import {wireGoals} from './goals-ui.js?v=goal-index-tabs-1';
import {wireScoreAudio} from './score-audio.js?v=wb7-isolated-1';
import {mountPursuitAlert} from './pursuit-alert.js?v=pursuit-alert-1';
import {conversionFrame,conversionStarFlight,conversionStarPosition,mergeTeamEffects,scoreRemainder} from './score-display.js?v=star-flight-2';

// 학급온도계: 동일 출처의 탭 간 양방향 동기화
// 점수는 즉시 확정하고, 애니메이션은 확정된 점수를 설명하는 시각 효과로만 사용합니다.
const sounds = {
  mainIncrease: new Audio('Sound/Egg up.MP3'),
  mainDecrease: new Audio('Sound/Egg down.MP3'),
  teamIncrease: new Audio('Sound/Plus.MP3'),
  teamDecrease: new Audio('Sound/Minus.MP3'),
  confirm: new Audio('Sound/Confirm.MP3'),
  success: new Audio('Sound/Success small.MP3'),
  pursuit: new Audio('Sound/pursuit-lock-on.wav') // SamsterBirdies, “lock on” (CC0), Freesound #467881.
};
const playSound = wireScoreAudio(sounds);
const monitorPursuit = createPursuitMonitor();
const showLocalPursuitAlert = window.frameElement ? null : mountPursuitAlert();

function updatePursuitAlert(state,key,day) {
  const warnings=monitorPursuit(state,day);
  if(!key || !warnings.length)return;
  const detail={warnings,play:()=>playSound(sounds.pursuit,1,'pursuit:'+key)};
  if(window.frameElement)window.frameElement.dispatchEvent(new CustomEvent('score-pursuit-alert',{detail}));
  else showLocalPursuitAlert(detail);
}

let count = 0;
let displayedClassScore = 0;
let teams = [];
let goalSystem = freshGoals(), localBaseline;
const step = 1, minScore = -10000, maxScore = 10000;
const defaultLinkPoints = 3;
const undoWindow = 2000;
let conversionPlayer=null;
let classFeedback=new AbortController();
const queuedConversions=[];
let linkEnabled = true;
let linkPoints = defaultLinkPoints;
let lastScoreChange = null;
const selectedTeams = new Set();

const numberElement = document.getElementById('number');
const scoreboard = document.getElementById('scoreboard');
const selectedTeamCount = document.getElementById('selected-team-count');
const createTeamsBtnWrap = document.getElementById('create-teams-btn-wrap');
const teamSetupModal = document.getElementById('team-setup-modal');
const managementModal = document.getElementById('management-modal');
const settingsPanel = document.getElementById('settings-panel');
const settingsToggleBtn = document.getElementById('settings-toggle-btn');
const goalManagementView = document.getElementById('goal-management-view');
const nextClassGoalBanner = document.getElementById('next-class-goal');
const nextClassGoalMessage = document.getElementById('next-class-goal-message');
const goalMessageToggle = document.getElementById('goal-message-toggle');
const teamGoalMotionToggle = document.getElementById('team-goal-motion-toggle');
const teamGoalTemplate = document.getElementById('team-goal-template');
const goalScoreFormat = new Intl.NumberFormat('ko-KR');
const progress = document.getElementById('score-progress');
const linkMode = document.getElementById('score-link-mode');
const linkRule = document.getElementById('score-link-rule');
const linkInput = document.getElementById('score-link-points');
const batchForm = document.getElementById('batch-score');
const batchDelta = document.getElementById('batch-delta');
const selectAllButton = document.getElementById('select-all-teams');
const undoButton = document.getElementById('undo-score');
const applyBatchButton = document.getElementById('apply-batch');

const BOARD_SCOPE = new URL('../', location.href).pathname;
const STORAGE_KEY = 'classThermometerStateV2:' + BOARD_SCOPE;
const CR2_SYNC_KEY = 'cr2_wb7_score_sync_v1';
const CR2_SYNC_CHANNEL = 'cr2-wb7-score-sync-v1';
const tabId = typeof crypto !== 'undefined' && crypto.randomUUID
  ? crypto.randomUUID() : String(Date.now()) + '-' + Math.random();
let cr2Channel = null, cr2Seq = 0, lastCr2Rev = '', lastCr2Sig = '', isApplyingCr2 = false;
try { cr2Channel = new BroadcastChannel(CR2_SYNC_CHANNEL); } catch {}
let serial = 0;
let lastAppliedVersion = null;
let initialized = false;
let sharedMode = false, sharedScore = null, sharedSend, sharedNotice, managementBase;
let scoreGroup, migrationSnapshot, deviceNames=new Map(), conflictViewKey;
const sharedBanner = document.getElementById('shared-score-banner');
const sharedMessage = document.getElementById('shared-score-message');
const conflictsButton = document.getElementById('score-conflicts');
const conflictsDialog = document.getElementById('score-conflict-dialog');
const bodyControls = document.querySelector('.container');
const goalUI = wireGoals({
  submit:submitGoal,teamList:()=>teams,classScore:()=>count,celebrate:(type,key)=>playSound(sounds.success,type==='team'?0.5:1,key),confirmSave:()=>playSound(sounds.confirm),
  modalState:scoreOverlayState,
  teamAccent(id) {
    const index=teams.findIndex(team=>team.id===id), card=scoreboard.children[index];
    return card ? getComputedStyle(card).getPropertyValue('--card-accent').trim() : null;
  }
});
const ownScoreEvents = new Set();
const previewedScoreEvents = new Set();
let tabScorePreview;
function submitGoal(operation) {
  if (sharedMode) return sendScore(operation);
  syncFromStorage();
  const previous=goalSystem;
  goalSystem=readGoals(previous);
  if (changeGoals({count,teams,goalSystem}, {...operation,key:crypto.randomUUID(),authoredAt:Date.now()}) && saveToStorage()) {
    renderCurrentState();
    return true;
  }
  goalSystem=previous;
  renderCurrentState();
  return false;
}
function speakEffect(effect,key) {
  if (effect?.kind==='team') playSound(effect.amount>0?sounds.teamIncrease:sounds.teamDecrease,1,key);
  if (effect?.classDiff) playSound(effect.classDiff>0?sounds.mainIncrease:sounds.mainDecrease,1,key);
}

function clearTabScorePreview() {
  clearTimeout(tabScorePreview?.timeout);
  tabScorePreview = undefined;
}

function cancelTabScorePreview() {
  if (!tabScorePreview) return;
  resetConversion();
  renderClassNumber(count);
  updateScoreProgress();
}

function previewTabScore({key,baseVersion,effect}) {
  if (!sharedMode || !sharedScore || sharedScore.version !== baseVersion || conversionPlayer || tabScorePreview ||
      typeof key !== 'string' || ownScoreEvents.has(key) || previewedScoreEvents.has(key) ||
      sharedScore.sounds?.some(item=>item.key === key) || effect?.kind !== 'team' ||
      !linkEnabled || effect.rate !== linkPoints || effect.oldCount !== count || effect.oldTotal !== totalTeamScore() ||
      !Number.isSafeInteger(effect.newTotal) || !effect.classDiff ||
      conversionFrame(effect.oldTotal,effect.newTotal,linkPoints).delta !== effect.classDiff) return;
  previewedScoreEvents.add(key);
  if (previewedScoreEvents.size>128) previewedScoreEvents.delete(previewedScoreEvents.values().next().value);
  tabScorePreview = {key,effect,timeout:setTimeout(cancelTabScorePreview,10000)};
  presentScoreEffect(effect);
}

function applySharedScore(model,live) {
  const previous = sharedScore;
  sharedScore = model;
  if (model?.undo && previous && model.version!==previous.version && ownScoreEvents.has(model.version) && model.effect) {
    const names=(model.undo.targets||[]).map(id=>model.state.teams.find(team=>team.id===id)?.name||'모둠');
    showQuickUndo(names,model.undo.amount);
  }
  bodyControls.inert = !model;
  const conflicts=model?fieldConflictOptions(model):[];
  sharedBanner.hidden = !!model && !conflicts.length && !model.notice;
  sharedMessage.textContent = model?.notice?.text || (model ? '' : '공유 점수판을 불러오는 중입니다. 기존 칠판은 교실 PC에서 공유 점수를 시작해 주세요.');
  conflictsButton.hidden = !conflicts.length;
  if (conflicts.length) conflictsButton.textContent = '점수 충돌 확인 ('+conflicts.length+')';
  if (conflictsDialog.open) drawConflicts(conflicts);
  if (!model) {
    applyStateFields({});
    updatePursuitAlert({count,teams,goalSystem});
    renderCurrentState();
    return;
  }
  if (live && previous) {
    const seen = new Set((previous.sounds || []).map(item=>item.key));
    for (const item of model.sounds || []) if (!seen.has(item.key) && !ownScoreEvents.has(item.key)) speakEffect(item.effect,item.key);
  }
  const {count: nextCount, teams: nextTeams, scoreLink, goalSystem: nextGoals} = model.state;
  const previewEffect = tabScorePreview?.effect;
  const keepPreview = previewEffect && tabScorePreview.key === model.version && model.effect?.kind === 'team' &&
    model.effect.oldCount === previewEffect.oldCount && model.effect.oldTotal === previewEffect.oldTotal &&
    model.effect.newTotal === previewEffect.newTotal && model.effect.rate === previewEffect.rate &&
    nextCount === count + previewEffect.classDiff;
  if (keepPreview) clearTabScorePreview();
  else if (tabScorePreview && (model.version !== previous?.version || model.notice?.key === tabScorePreview.key)) {
    cancelTabScorePreview();
  }
  const sameTeamOrder = teams.length === nextTeams.length && teams.every((team,index)=>team.id === nextTeams[index].id);
  if (!sameTeamOrder) selectedTeams.clear();
  const announce = live || ownScoreEvents.has(model.version);
  updatePursuitAlert(model.state,previous && announce ? model.version : null);
  const sameScores = count === nextCount && linkEnabled === scoreLink.enabled && linkPoints === scoreLink.points &&
    sameTeamOrder && teams.every((team,index)=>team.score === nextTeams[index].score && team.name === nextTeams[index].name);
  if (sameScores) {
    // Syncing an unchanged score must not interrupt an already queued conversion.
    if (JSON.stringify(goalSystem) !== JSON.stringify(nextGoals)) {
      goalSystem = readGoals(nextGoals);
      completeReachedAutomaticGoals({count,teams,goalSystem});
      renderGoalFeedback(announce);
    }
    renderBatchControls();
    return;
  }
  const effect = previous && previous.version !== model.version && !previewedScoreEvents.has(model.version) && model.effect?.oldCount === count
    && (model.effect.kind !== 'team' || model.effect.oldTotal === totalTeamScore()) ? model.effect : null;
  applyStateFields(structuredClone(model.state));
  renderCurrentState(effect,announce,keepPreview);
  publishToCr2();
}

window.whiteboardScore = {
  localSnapshot: () => initialized
    ? structuredClone(sharedMode ? readStoredState() || migrationSnapshot : snapshot(undefined)) : null,
  preview: previewTabScore,
  receive({shared, model, send, notice, live, deviceNames:registered}) {
    sharedSend = send;
    sharedNotice = notice;
    deviceNames=new Map((registered||[]).map(({id,label})=>[id,label]));
    if (shared) {
      if (!sharedMode) {
        migrationSnapshot = structuredClone(snapshot(undefined));
        goalUI.reset();ownScoreEvents.clear();
        selectedTeams.clear();
        lastScoreChange = null;
        scoreGroup = null;
      }
      sharedMode = true;
      applySharedScore(model,live);
    } else if (sharedMode) {
      goalUI.reset();ownScoreEvents.clear();previewedScoreEvents.clear();
      sharedMode = false;
      sharedScore = null;
      if (conflictsDialog.open) conflictsDialog.close();
      bodyControls.inert = false;
      sharedBanner.hidden = true;
      lastScoreChange = null;
      selectedTeams.clear();
      loadFromStorage();
      updatePursuitAlert({count,teams,goalSystem});
      renderCurrentState();
    }
  },
  saveLocal(model) {
    const state = {...structuredClone(model),version:tabId + ':' + (++serial),effect:null};
    localStorage.setItem(STORAGE_KEY,JSON.stringify(state));
    if (!sharedMode) syncFromStorage(state);
  }
};

function sendScore(operation,preview,key=crypto.randomUUID()) {
  if (!sharedScore || !sharedSend) return;
  ownScoreEvents.add(key);
  if (ownScoreEvents.size>128) ownScoreEvents.delete(ownScoreEvents.values().next().value);
  return sharedSend({...operation,key,authoredAt:Date.now()},preview);
}
function sharedDelta(amount, targets = null, effect,key) {
  const signature = JSON.stringify([amount,targets]), now = performance.now();
  if (scoreGroup?.signature !== signature || now-scoreGroup.time > undoWindow) {
    scoreGroup = {id:crypto.randomUUID(),signature};
  }
  scoreGroup.time = now;
  const preview = effect?.kind === 'team' && effect.classDiff ? {baseVersion:sharedScore.version,effect} : undefined;
  sendScore({kind:'score-delta',amount,targets,group:scoreGroup.id,fieldBasis:scoreDeltaBasis(sharedScore)},preview,key);
}
function drawConflicts(conflicts) {
  if (!conflicts.length) {
    if (conflictsDialog.open) conflictsDialog.close();
    return;
  }
  const key=JSON.stringify([conflicts,[...deviceNames]]);
  if (key===conflictViewKey) return;
  conflictViewKey=key;
  const container=document.getElementById('score-conflict-fields');
  container.replaceChildren(...conflicts.map(conflict=>{
    const group=document.createElement('fieldset');
    group.className='score-conflict-field';
    const title=document.createElement('legend');
    title.textContent=conflict.label;
    group.append(title);
    const choices=[{value:conflict.server,label:'서버 값'},...conflict.candidates.map(({value,devices})=>({
      value,label:devices.map(device=>deviceNames.get(device.id)||device.label||'다른 기기').join(' · ')
    }))];
    for (const {value,label} of choices) {
      const control=document.createElement('button');
      control.type='button';control.className='dialog-action';
      control.textContent=label+' · '+value+'점';
      control.onclick=async()=>{
        control.disabled=true;
        await sendScore({kind:'score-field-choice',field:conflict.field,stamp:conflict.stamp,value});
        control.disabled=false;
      };
      group.append(control);
    }
    return group;
  }));
}
conflictsButton.onclick=()=>{
  const conflicts=sharedScore?fieldConflictOptions(sharedScore):[];
  if (!conflicts.length) return;
  drawConflicts(conflicts);
  if (!conflictsDialog.open) conflictsDialog.showModal();
};

function buildCr2Sig(c, teamList) {
  return JSON.stringify({
    count: Math.trunc(Number(c) || 0),
    teams: (teamList || []).map(t => ({
      id: String(t?.id || ''),
      name: String(t?.name || ''),
      score: Math.trunc(Number(t?.score) || 0),
      members: Array.isArray(t?.members)
        ? t.members.map(m => `${m.id}:${m.name}:${m.avatarId}`).join(',')
        : ''
    }))
  });
}

function readCr2SyncPacket() {
  try {
    const raw = localStorage.getItem(CR2_SYNC_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function publishToCr2() {
  if (isApplyingCr2) return;
  const sig = buildCr2Sig(count, teams);
  if (sig === lastCr2Sig) return;
  lastCr2Sig = sig;
  const rev = 'wb7-' + tabId + '-' + (++cr2Seq);
  lastCr2Rev = rev;
  const packet = {
    rev,
    source: 'wb7',
    updatedAt: Date.now(),
    count,
    teams: teams.map(t => ({ id: t.id, name: t.name, score: t.score }))
  };
  try { localStorage.setItem(CR2_SYNC_KEY, JSON.stringify(packet)); } catch {}
  try { cr2Channel?.postMessage(packet); } catch {}
}

function applyCr2Packet(packet) {
  if (!packet || typeof packet !== 'object' || !Array.isArray(packet.teams)) return;
  if (packet.rev && packet.rev === lastCr2Rev) return;

  const nextCount = Math.max(minScore, Math.min(maxScore, Math.trunc(Number(packet.count) || 0)));
  const nextTeams = packet.teams.slice(0, 24).map((t, idx) => {
    const prevTeam = teams.find(x => x.id === String(t?.id || ''));
    const members = Array.isArray(t?.members)
      ? t.members.map(m => ({ id: String(m.id || ''), name: String(m.name || ''), avatarId: Number(m.avatarId) || 1 }))
      : (Array.isArray(prevTeam?.members) ? prevTeam.members : []);
    return {
      id: String(t?.id || ('grp-' + (idx + 1))),
      name: String(t?.name || ('모둠 ' + (idx + 1))).trim() || ('모둠 ' + (idx + 1)),
      score: Math.max(minScore, Math.min(maxScore, Math.trunc(Number(t?.score) || 0))),
      members
    };
  });

  const incomingSig = buildCr2Sig(nextCount, nextTeams);
  lastCr2Rev = packet.rev || '';
  if (incomingSig === buildCr2Sig(count, teams)) {
    lastCr2Sig = incomingSig;
    return;
  }

  isApplyingCr2 = true;
  try {
    lastCr2Sig = incomingSig;
    if (!initialized) {
      count = nextCount;
      teams = nextTeams;
      const initVer = tabId + ':' + (++serial);
      lastAppliedVersion = initVer;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...snapshot(initVer), effect: null }));
      } catch {}
      return;
    }

    if (sharedMode) {
      if (sharedScore?.state && packet.source === 'cr2') {
        const patch = scorePatch(sharedScore.state, {
          count: nextCount,
          teams: nextTeams,
          scoreLink: { enabled: linkEnabled, points: linkPoints }
        });
        if (patch.numbers.length || patch.renamed.length || patch.added.length || patch.removed.length) {
          const dispatchPatch = () => sendScore({ kind: 'score-patch', patch });
          if (navigator.locks) {
            navigator.locks.request('cr2-wb7-shared-patch:' + BOARD_SCOPE, { ifAvailable: true }, lock => {
              if (lock) return dispatchPatch();
            }).catch(() => {});
          } else {
            dispatchPatch();
          }
        }
      }
      return;
    }

    if (teams.length !== nextTeams.length || teams.some((t, i) => t.id !== nextTeams[i].id || t.name !== nextTeams[i].name)) {
      selectedTeams.clear();
    }
    lastScoreChange = null;
    resetConversion();
    count = nextCount;
    teams = nextTeams;
    const version = tabId + ':' + (++serial);
    reconcileGoals({ count, teams, goalSystem }, localBaseline || { count, teams }, { key: version, authoredAt: Date.now() });
    localBaseline = { count, teams: structuredClone(teams) };
    lastAppliedVersion = version;
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...snapshot(version), effect: null }));
    } catch {}
    renderCurrentState(null, false);
    updatePursuitAlert({ count, teams, goalSystem }, version);
  } finally {
    isApplyingCr2 = false;
  }
}

function seedFromCr2IndexedDbIfNeeded() {
  if (readCr2SyncPacket()) return;
  if (typeof indexedDB === 'undefined') return;
  let aborted = false;
  try {
    const req = indexedDB.open('Class123RestoredDB');
    req.onupgradeneeded = () => {
      aborted = true;
      req.transaction?.abort();
    };
    req.onsuccess = () => {
      const db = req.result;
      if (aborted || !db.objectStoreNames.contains('appState')) {
        db.close();
        return;
      }
      try {
        const tx = db.transaction('appState', 'readonly');
        const getReq = tx.objectStore('appState').get('main');
        getReq.onsuccess = () => {
          const cr2 = getReq.result;
          db.close();
          if (!cr2 || readCr2SyncPacket()) return;
          const groups = [...(cr2.groups || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
          const activeStudents = (cr2.students || []).filter(s => !s.trashed);
          const baseMode = cr2.wbScoreboard?.baseGroupMode === 'avg' ? 'avg' : 'sum';
          const specialMap = cr2.wbScoreboard?.specialGroupScores || {};
          const seededTeams = groups.map(g => {
            const members = activeStudents.filter(s => s.groupId === g.id);
            const sum = members.reduce((acc, m) => acc + (Math.trunc(Number(m.score)) || 0), 0);
            const base = baseMode === 'avg' ? (members.length ? Math.floor(sum / members.length) : 0) : sum;
            const sp = Math.trunc(Number(specialMap[g.id] || 0));
            return {
              id: String(g.id),
              name: String(g.name || '모둠'),
              score: base + sp,
              members: members.map(m => ({ id: String(m.id), name: String(m.name || ''), avatarId: Number(m.avatarId) || 1 }))
            };
          });
          const seededPacket = {
            rev: 'cr2-idb-seed-' + Date.now(),
            source: 'cr2',
            updatedAt: Date.now(),
            count: Math.trunc(Number(cr2.growth?.eggs) || 0),
            teams: seededTeams
          };
          try { localStorage.setItem(CR2_SYNC_KEY, JSON.stringify(seededPacket)); } catch {}
          applyCr2Packet(seededPacket);
        };
        getReq.onerror = () => db.close();
      } catch {
        db.close();
      }
    };
  } catch {}
}

if (cr2Channel) {
  cr2Channel.onmessage = ({ data }) => {
    if (data?.source === 'cr2') applyCr2Packet(data);
  };
}

function readStoredState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch (error) {
    console.error('저장 데이터 읽기 실패:', error);
    return null;
  }
}
function loadFromStorage() {
  const state = readStoredState();
  if (state) {
    applyStateFields(state);
    lastAppliedVersion = state.version || null;
    if (!state.goalSystem) {
      try {
        localStorage.setItem(STORAGE_KEY,JSON.stringify({...snapshot(state.version),effect:null}));
      } catch (error) {console.error('목표 설정 초기화 실패:',error);}
    }
    const cr2Packet = readCr2SyncPacket();
    if (cr2Packet) applyCr2Packet(cr2Packet);
    else lastCr2Sig = buildCr2Sig(count, teams);
    return;
  }
  // 과거 버전의 네 개 저장 키를 처음 열 때 가져옵니다. (경로 단위로 분리하여 타 칠판 데이터와 섞이지 않음)
  try {
    count = parseInt(localStorage.getItem('mainScore:' + BOARD_SCOPE), 10) || 0;
    teams = JSON.parse(localStorage.getItem('teams:' + BOARD_SCOPE)) || [];
    teams = normalizeTeams(teams);
  } catch (error) {
    console.error('기존 저장 데이터 읽기 실패:', error);
    count = 0; teams = [];
  }
  goalSystem = freshGoals();
  try {
    localStorage.removeItem('classGoals:' + BOARD_SCOPE);
    localStorage.removeItem('teamGoals:' + BOARD_SCOPE);
  } catch {}
  const cr2Packet = readCr2SyncPacket();
  if (cr2Packet) applyCr2Packet(cr2Packet);
  else lastCr2Sig = buildCr2Sig(count, teams);
}
function normalizeTeams(value) {
  return (Array.isArray(value)?value:[]).map((team,index)=>({...team,id:team.id||'legacy-team:'+index}));
}
function applyStateFields(state) {
  count = Number.isFinite(state.count) ? state.count : 0;
  teams = normalizeTeams(state.teams);
  goalSystem = readGoals(state.goalSystem);
  completeReachedAutomaticGoals({count,teams,goalSystem});
  localBaseline = {count,teams:structuredClone(teams)};
  linkEnabled = state.scoreLink?.enabled !== false;
  linkPoints = validLinkPoints(state.scoreLink?.points) ? state.scoreLink.points : defaultLinkPoints;
}
function snapshot(version) {
  return {
    version, count, teams, goalSystem,
    scoreLink: { enabled: linkEnabled, points: linkPoints }
  };
}
function fitGoalMessage(target,toggle) {
  const viewport = target.querySelector('.goal-message-viewport');
  const text = viewport.querySelector('.goal-message-text');
  const width = text.getBoundingClientRect().width;
  const bounds = viewport.getBoundingClientRect();
  let available = bounds.width;
  if (toggle && !toggle.hidden && bounds.height > 0) {
    const button = toggle.getBoundingClientRect();
    if (button.top < bounds.bottom && button.bottom > bounds.top) {
      available += button.width + (parseFloat(getComputedStyle(toggle.parentElement).columnGap) || 0);
    }
  }
  const overflows = bounds.width > 0 && width > available + 1;
  target.classList.toggle('goal-overflowing',overflows);
  if (toggle) toggle.hidden = !overflows;
  if (overflows) target.style.setProperty('--goal-message-duration',Math.max(8,(width+40)/34)+'s');
  return overflows;
}
function wireGoalMotion(root,toggle,label) {
  const setPaused = paused => {
    root.classList.toggle('goal-paused',paused);
    toggle.textContent = paused ? '▶' : 'Ⅱ';
    toggle.setAttribute('aria-label',label + (paused ? ' 재생' : ' 일시 정지'));
  };
  toggle.onclick = ()=>setPaused(!root.classList.contains('goal-paused'));
  setPaused(false);
}
wireGoalMotion(nextClassGoalBanner,goalMessageToggle,'학급 목표 메시지');
wireGoalMotion(scoreboard,teamGoalMotionToggle,'모둠 목표 메시지');
let goalMessageFrame = null;
function scheduleGoalMessageFit() {
  if (goalMessageFrame!==null) return;
  goalMessageFrame=requestAnimationFrame(()=>{
    goalMessageFrame=null;
    fitGoalMessage(nextClassGoalBanner,goalMessageToggle);
    let teamOverflowing = false;
    for (const target of scoreboard.querySelectorAll('.team-goal-target:not([hidden])')) {
      if (fitGoalMessage(target)) teamOverflowing = true;
    }
    teamGoalMotionToggle.hidden = !teamOverflowing;
  });
}
const goalMessageResize = new ResizeObserver(scheduleGoalMessageFit);
goalMessageResize.observe(nextClassGoalMessage);
goalMessageResize.observe(scoreboard);
goalMessageResize.observe(document.getElementById('team-viewport'));
document.fonts?.ready.then(scheduleGoalMessageFit);

function renderNextGoal(target,next,pursuit=null) {
  target.toggleAttribute('data-pursuit-warning',!!pursuit);
  target.hidden = !next && !pursuit;
  scheduleGoalMessageFit();
  if (!next && !pursuit) return;
  const score = target.querySelector('.score-goal-value');
  const messageCell = target.querySelector('.score-goal-message');
  const text = messageCell.querySelector('.goal-message-text');
  const label = pursuit ? '추격당함' : `${goalScoreFormat.format(next.score)}점`;
  const message = pursuit ? pursuit.message ?? '' : next.additional
    ? next.message ? `${next.message} 외 ${next.additional}개` : `목표 ${next.additional+1}개`
    : next.message ?? '';
  if (score.textContent !== label) score.textContent = label;
  if (text.textContent !== message) {
    text.textContent = message;
    text.nextElementSibling.textContent = message;
    messageCell.title = message;
    for (const animation of text.parentElement.getAnimations()) animation.currentTime=0;
  }
  messageCell.hidden = !message;
}
function renderActivities() {
  for (const kind of ['class','team']) {
    const rule=goalSystem[kind+'Pursuit'];
    const limit=pursuitScore(rule);
    const bar=document.getElementById(kind+'-pursuit');
    bar.hidden=!rule?.enabled;
    if (rule?.enabled) {
      const label='현재 '+(kind==='class'?'학급':'모둠')+' 추격자 '+limit+'점'+(rule.message?' · '+rule.message:'');
      const track=bar.querySelector('.pursuit-track');
      if (track.firstElementChild.textContent!==label) {
        for (const span of track.children) span.textContent=label;
        track.style.animationDuration=Math.max(8,label.length*.38)+'s';
      }
    }
    if (kind==='class') {
      const behind=!!rule?.enabled && count<=limit;
      document.querySelector('.main-scoreboard').classList.toggle('pursuit-behind',behind);
      renderNextGoal(nextClassGoalBanner,behind?null:nextClassGoal(goalSystem,count),behind?rule:null);
    } else teams.forEach((team,i)=>{
      const card=scoreboard.children[i];
      if (!card) return;
      const behind=!!rule?.enabled && team.score<=limit;
      const warning=card.querySelector('.team-pursuit-warning');
      const select=card.querySelector('.team-select-btn');
      card.classList.toggle('pursuit-behind',behind);
      warning.hidden=!behind;
      renderNextGoal(card.querySelector('.team-goal-target'),behind?null:nextTeamGoal(goalSystem,team),behind?rule:null);
      if (behind) select.setAttribute('aria-describedby',warning.id);
      else select.removeAttribute('aria-describedby');
    });
  }
}
const pursuitEditor=document.getElementById('pursuit-editor');
const pursuitForms=[...pursuitEditor.querySelectorAll('form')];
function selectPursuit(kind) {
  for (const form of pursuitForms) {
    const selected=form.dataset.kind===kind;
    const tab=document.getElementById('pick-'+form.dataset.kind);
    form.hidden=!selected;
    tab.setAttribute('aria-selected',String(selected));
    tab.tabIndex=selected?0:-1;
  }
}
function showPursuitFields(fields) {
  fields.step.parentElement.hidden=fields.mode.value==='manual';
  fields.weekday.parentElement.hidden=fields.mode.value!=='weekly';
}
function editPursuit(kind) {
  setSettingsOpen(false);
  for (const form of pursuitForms) {
    const fields=form.elements,rule=goalSystem[form.dataset.kind+'Pursuit'];
    form.dataset.base=rule?.revision??'';
    fields.enabled.checked=rule?.enabled??false;
    fields.score.value=pursuitScore(rule);
    fields.message.value=rule?.message??'';
    fields.mode.value=rule?.mode??'manual';
    fields.weekday.value=rule?.weekday??1;
    fields.step.value=rule?.step??1;
    fields.status.value='';
    showPursuitFields(fields);
  }
  selectPursuit(kind);
  scoreModalState(true);pursuitEditor.showModal();
}
for (const form of pursuitForms) {
  const kind=form.dataset.kind,fields=form.elements;
  const tab=document.getElementById('pick-'+kind);
  tab.onclick=()=>selectPursuit(kind);
  tab.onkeydown=event=>{
    const targets={ArrowLeft:kind==='class'?'team':'class',ArrowRight:kind==='class'?'team':'class',Home:'class',End:'team'};
    const target=targets[event.key];
    if(!target)return;
    event.preventDefault();
    selectPursuit(target);
    document.getElementById('pick-'+target).focus();
  };
  document.getElementById(kind+'-pursuit').onclick=()=>editPursuit(kind);
  fields.mode.onchange=()=>showPursuitFields(fields);
  form.oninput=()=>{fields.status.value='';};
  form.onsubmit=async event=>{
    event.preventDefault();
    const slot=kind+'Pursuit';
    const value={enabled:fields.enabled.checked,score:fields.score.valueAsNumber,message:fields.message.value.trim(),
      mode:fields.mode.value,weekday:Number(fields.weekday.value),step:fields.step.valueAsNumber,day:schoolDay()};
    fields.save.disabled=true;
    try {
      if (await submitGoal({kind:'score-activity',slot,base:form.dataset.base||null,value})) {
        form.dataset.base=goalSystem[slot]?.revision??'';
        fields.status.value='저장했습니다.';
      } else fields.status.value='다른 화면에서 변경했습니다. 닫고 다시 열어 주세요.';
    } finally {fields.save.disabled=false;}
  };
}
document.getElementById('manage-pursuit').onclick=()=>editPursuit('class');
document.getElementById('pursuit-close').onclick=()=>pursuitEditor.close();
pursuitEditor.onclose=()=>scoreModalState(false);
function refreshPursuitDay() {
  renderActivities();
  const state=sharedMode ? sharedScore?.state : {count,teams,goalSystem};
  const day=schoolDay();
  if(initialized && state) {
    const version=sharedMode ? sharedScore.version : lastAppliedVersion;
    updatePursuitAlert(state,`day:${day}:${version??''}`,day);
  }
}
function schedulePursuitDay() {
  refreshPursuitDay();
  setTimeout(schedulePursuitDay,86400000-(Date.now()+9*3600000)%86400000+100);
}
setTimeout(schedulePursuitDay,0);
document.addEventListener('visibilitychange',()=>{if(!document.hidden)refreshPursuitDay();});
function renderClassGoalFeedback(announce) {
  goalUI.update(goalSystem,announce);
  goalUI.giftGroup(document.getElementById('class-goal-gifts'));
}
function renderGoalFeedback(announce) {
  renderActivities();
  renderClassGoalFeedback(announce);
  for (const [index,team] of teams.entries()) {
    const card = scoreboard.children[index];
    if (!card) continue;
    goalUI.giftGroup(card.querySelector('[data-team-gifts]'),team.id);
  }
}
function saveToStorage(effect = null, base = sharedScore?.state,key) {
  if (sharedMode) {
    if (!sharedScore) return;
    if (effect) sharedDelta(effect.inputAmount ?? effect.classDiff,effect.targets,effect,key);
    else {
      scoreGroup = null;
      const patch=scorePatch(base,snapshot(undefined));
      if (patch.numbers.length || patch.renamed.length || patch.added.length || patch.removed.length || patch.link) {
        sendScore({kind:'score-patch',patch});
      }
    }
    return;
  }
  const version = key ?? (tabId + ':' + (++serial));
  reconcileGoals({count,teams,goalSystem},localBaseline||{count,teams},{key:version,authoredAt:Date.now()});
  localBaseline={count,teams:structuredClone(teams)};
  renderGoalFeedback(true);
  const state = {...snapshot(version),effect};
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  } catch (error) {
    console.error('상태 저장 실패:', error);
    // 저장에 실패했다면 다른 탭에 성공한 것처럼 알리지 않습니다.
    return;
  }
  lastAppliedVersion = version;
  updatePursuitAlert(state,version);
  publishToCr2();
  return true;
}
function syncFromStorage(state = readStoredState()) {
  if (sharedMode || !state || !state.version || state.version === lastAppliedVersion) return;
  const remoteTeams = Array.isArray(state.teams) ? state.teams : [];
  if (teams.length !== remoteTeams.length || teams.some((team, index) => team.name !== remoteTeams[index].name)) {
    selectedTeams.clear();
  }
  lastScoreChange = null;
  applyStateFields(state);
  lastAppliedVersion = state.version;
  renderCurrentState(state.effect, true);
  updatePursuitAlert({count,teams,goalSystem},state.version);
  speakEffect(state.effect,state.version);
}
window.addEventListener('storage', event => {
  if (event.key === CR2_SYNC_KEY && event.newValue && initialized) {
    try {
      const packet = JSON.parse(event.newValue);
      if (packet?.source === 'cr2') applyCr2Packet(packet);
    } catch {}
    return;
  }
  if (event.key !== STORAGE_KEY || !event.newValue || !initialized) return;
  try {
    const next=JSON.parse(event.newValue);
    const previous=event.oldValue ? JSON.parse(event.oldValue) : null;
    // Use each event's own snapshot so a burst does not collapse into its final score.
    if(previous?.version===lastAppliedVersion || !previous?.version && !lastAppliedVersion)syncFromStorage(next);
    else if(readStoredState()?.version===next.version)syncFromStorage(next);
  } catch(error) {console.error('점수 동기화 실패:',error);}
});

function renderCurrentState(effect,announce=false,keepConversion=false) {
  if(!effect && !keepConversion){resetConversion();renderClassNumber(count);}
  renderLinkSettings();
  renderClassGoalFeedback(announce);
  renderTeams();
  if(effect)presentScoreEffect(effect);
  else if(!keepConversion)updateScoreProgress();
  // 관리 모달에 입력 중인 값은 원격 수신으로 덮어쓰지 않습니다.
}
function displayFloatingNumber(element, amount, topStart, topEnd) {
  if (!element) return;
  element.textContent = (typeof amount === 'number' && amount > 0 ? '+' : '') + amount;
  element.style.color = typeof amount !== 'number' ? 'var(--text-color)'
    : amount > 0 ? 'var(--secondary-color)' : 'var(--accent-color)';
  element.style.top = topStart;
  element.style.opacity = 1;
  setTimeout(() => { element.style.opacity = 0; element.style.top = topEnd; }, 600);
}
function renderClassNumber(score) {
  displayedClassScore=score;
  const text = String(score);
  numberElement.textContent = text;
  numberElement.toggleAttribute('data-long-score', text.length >= 5);
}
function recordScoreChange(key = null) {
  const now = performance.now();
  if (key && lastScoreChange?.key === key && now - lastScoreChange.time <= undoWindow) {
    lastScoreChange.time = now;
    return;
  }
  lastScoreChange = { key, time: now, count, scores: teams.map(team => team.score) };
}
const quickUndo=document.getElementById('quick-undo');
let quickUndoTimer,quickUndoVersion;
function showQuickUndo(names,amount) {
  if (!amount) return;
  const target=names.length ? names.join(' · ') : '학급';
  document.getElementById('quick-undo-label').textContent=target+' '+(names.length>1?'각 ':'')+(amount>0?'+':'')+amount;
  quickUndoVersion=sharedMode?sharedScore.version:lastAppliedVersion;
  quickUndo.hidden=false;
  clearTimeout(quickUndoTimer);
  quickUndoTimer=setTimeout(()=>quickUndo.hidden=true,5000);
}
quickUndo.querySelector('button').onclick=()=>{
  if (quickUndoVersion===(sharedMode?sharedScore?.version:lastAppliedVersion)) undoScore();
  quickUndo.hidden=true;
};
function undoScore() {
  if (sharedMode) {
    scoreGroup = null;
    sendScore({kind:'score-undo',base:sharedScore?.version});
    return;
  }
  syncFromStorage();
  if (!lastScoreChange) return;
  const previous = lastScoreChange;
  lastScoreChange = null;
  count = previous.count;
  teams.forEach((team, index) => { team.score = previous.scores[index]; });
  numberElement.className = '';
  renderCurrentState();
  saveToStorage();
}
function changeClassScore(amount) {
  syncFromStorage();
  const next = count + amount;
  if (next < minScore || next > maxScore || sharedMode && !sharedScore) return;
  cancelTabScorePreview();
  recordScoreChange(`class:${amount}`);
  const old = count;
  count = next;
  const effect={kind:'class',oldCount:old,classDiff:amount};
  const key=crypto.randomUUID();
  presentScoreEffect(effect,key);
  renderBatchControls();
  saveToStorage(effect,undefined,key);
  if (!sharedMode) showQuickUndo([],count-lastScoreChange.count);
  window.frameElement?.dispatchEvent(new CustomEvent('wb7-local-score-fx', {
    detail: {
      items: [{
        type: amount > 0 ? 'egg' : 'egg-minus',
        delta: amount,
        eggsNow: count,
        playEggSound: false
      }]
    }
  }));
}
function increment() { changeClassScore(step); }
function decrement() { changeClassScore(-step); }
function syncAllTeamsScore(amount) { // 이전 호출과의 호환을 위해 유지합니다.
  syncFromStorage();
  changeTeamScores(teams.map((_, index) => index), amount);
}
function updateMainScoreFromTeams(oldTotalTeamScore) { return; } // 과거 코드와의 호환용

function showTeamSetupModal() {
  teamSetupModal.style.display = 'flex';
  document.getElementById('team-count').focus();
}
function hideTeamSetupModal() { teamSetupModal.style.display = 'none'; }
function createTeams() {
  syncFromStorage();
  let n = parseInt(document.getElementById('team-count').value, 10) || 4;
  n = Math.max(1, Math.min(n, 24 - teams.length));
  if (teams.length >= 24) return;
  lastScoreChange = null;
  for (let i = 0; i < n; i++) teams.push({ id:crypto.randomUUID(), name: `모둠 ${teams.length + 1}`, score: 0 });
  hideTeamSetupModal();
  renderTeams();
  saveToStorage();
  playSound(sounds.confirm);
}
function renderTeams() {
  const hasTeams = teams.length > 0;
  createTeamsBtnWrap.style.display = hasTeams ? 'none' : 'flex';
  document.getElementById('team-viewport').hidden = !hasTeams;
  scoreboard.innerHTML = '';
  teams.forEach((team, idx) => {
    const card = document.createElement('div');
    card.className = 'team-card';
    const selectButton = document.createElement('button');
    selectButton.type = 'button';
    selectButton.className = 'team-select-btn';
    selectButton.onclick = () => {
      if (selectedTeams.has(idx)) selectedTeams.delete(idx);
      else selectedTeams.add(idx);
      renderBatchControls();
    };
    card.appendChild(selectButton);
    const nameSpan = document.createElement('span');
    nameSpan.id = `team-name-${idx}`;
    nameSpan.className = 'team-name';
    nameSpan.textContent = team.name;
    nameSpan.title = team.name;
    const target = teamGoalTemplate.content.firstElementChild.cloneNode(true);
    const title = document.createElement('span');
    title.className = 'team-title-row';
    selectButton.appendChild(target);
    const numberSpan = document.createElement('span');
    numberSpan.id = `team-number-${idx}`;
    numberSpan.className = 'team-number';
    renderTeamNumber(numberSpan, team.score);
    selectButton.setAttribute('aria-labelledby',`${nameSpan.id} ${numberSpan.id}`);
    const gifts=document.createElement('div');
    gifts.className='team-goal-gifts';gifts.dataset.teamGifts=team.id;
    goalUI.giftGroup(gifts,team.id);
    const scoreLine = document.createElement('div');
    scoreLine.className = 'team-score-line';
    const warning=document.createElement('span');
    warning.className='team-pursuit-warning';
    warning.id=`team-pursuit-warning-${idx}`;
    warning.hidden=true;
    warning.innerHTML='<span aria-hidden="true">⚠</span><span class="team-pursuit-label">추격 중</span>';
    title.append(warning,nameSpan,gifts);
    card.appendChild(title);
    scoreLine.appendChild(numberSpan);
    const controls = document.createElement('div');
    controls.className = 'team-controls';
    controls.appendChild(scoreLine);
    card.appendChild(controls);
    const changeEl = document.createElement('div');
    changeEl.id = `team-change-${idx}`; changeEl.className = 'team-change';
    card.appendChild(changeEl);
    const steps = document.createElement('div');
    steps.className = 'team-steps';
    for (const delta of [-step, step]) {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = delta < 0 ? 'team-minus-btn' : 'team-plus-btn';
      button.textContent = delta < 0 ? '−' : '+';
      button.setAttribute('aria-label', `${team.name} 1점 ${delta < 0 ? '차감' : '추가'}`);
      button.onclick = () => changeTeamScore(idx, delta);
      steps.appendChild(button);
    }
    card.appendChild(steps);
    const remove=document.createElement('button');
    remove.type='button';remove.className='team-remove';remove.textContent='×';
    remove.setAttribute('aria-label',team.name+' 삭제');
    remove.onclick=async()=>{
      const name=team.name;
      const version=sharedMode ? sharedScore?.version : lastAppliedVersion;
      if(!await confirmTeamDelete(name))return;
      syncFromStorage();
      if((sharedMode ? sharedScore?.version : lastAppliedVersion)!==version || teams[idx]?.name!==name) {
        if (sharedMode) sharedNotice?.('점수가 변경되었습니다. 모둠 삭제를 다시 선택해 주세요.');
        return;
      }
      teams.splice(idx,1);
      selectedTeams.clear();lastScoreChange=null;
      renderCurrentState();saveToStorage();
    };
    card.appendChild(remove);
    scoreboard.appendChild(card);
  });
  renderBatchControls();
  if(!conversionPlayer)updateScoreProgress();
}
function confirmTeamDelete(name) {
  const dialog=document.getElementById('team-delete-dialog');
  if(dialog.open)return Promise.resolve(false);
  document.getElementById('team-delete-message').textContent=`“${name}” 모둠을 삭제할까요?`;
  dialog.returnValue='cancel';
  return new Promise(resolve=>{
    dialog.addEventListener('close',()=>resolve(dialog.returnValue==='delete'),{once:true});
    dialog.showModal();
  });
}
function renderTeamNumber(element, score) {
  const text = String(score);
  element.textContent = text;
  element.toggleAttribute('data-long-score', text.length >= 4);
}

function renderBatchControls() {
  renderActivities();
  Array.from(scoreboard.children).forEach((card, index) => {
    const selected = selectedTeams.has(index);
    card.classList.toggle('team-selected', selected);
    card.querySelector('.team-select-btn').setAttribute('aria-pressed', String(selected));
  });
  if (quickUndoVersion!==(sharedMode?sharedScore?.version:lastAppliedVersion) || !(sharedMode?sharedScore?.undo:lastScoreChange)) quickUndo.hidden=true;
  const canUndo = sharedMode ? !!sharedScore?.undo : !!lastScoreChange;
  batchForm.hidden = teams.length === 0 && !canUndo;
  selectAllButton.textContent = selectedTeams.size ? '전체해제' : '전체선택';
  selectAllButton.disabled = !teams.length;
  const targetCount = selectedTeams.size;
  selectedTeamCount.textContent = targetCount ? `${targetCount}모둠 선택` : '';
  applyBatchButton.setAttribute('aria-label', targetCount ? `${targetCount}모둠에 반영` : '반영');
  updateBatchButton();
  undoButton.disabled = !canUndo;
}

function updateBatchButton() {
  const delta = batchDelta.valueAsNumber;
  document.getElementById('batch-reset').hidden = !Number.isFinite(delta) || delta===0;
  applyBatchButton.disabled = !selectedTeams.size || !Number.isSafeInteger(delta) || delta === 0;
}

function totalTeamScore() {
  return teams.reduce((sum, team) => sum + team.score, 0);
}
function changeTeamScore(index, amount) {
  changeTeamScores([index], amount, `team:${index}:${amount}`);
}
// 하나의 일괄 입력은 모둠과 학급 점수 범위를 함께 확인한 뒤 한 번에 저장합니다.
function changeTeamScores(indices, amount, undoKey = null) {
  syncFromStorage();
  if (!Number.isSafeInteger(amount) || !amount || !indices.length) return;
  const nextScores = indices.map(index => teams[index]?.score + amount);
  if (nextScores.some(score => !Number.isFinite(score) || score < minScore || score > maxScore)) return;
  const oldTotal = totalTeamScore();
  const newTotal = oldTotal + amount * indices.length;
  const oldCount = count;
  const classDiff = linkEnabled
    ? Math.floor(newTotal / linkPoints) - Math.floor(oldTotal / linkPoints) : 0;
  if (count + classDiff > maxScore || count + classDiff < minScore) return;

  cancelTabScorePreview();
  recordScoreChange(undoKey);
  indices.forEach((index, position) => {
    const next = nextScores[position];
    teams[index].score = next;
    const numberEl = document.getElementById(`team-number-${index}`);
    if (numberEl) {
      renderTeamNumber(numberEl, next);
      numberEl.className = 'team-number ' + (amount > 0 ? 'team-increase' : 'team-decrease');
      setTimeout(() => { numberEl.className = 'team-number'; }, 200);
    }
    displayFloatingNumber(document.getElementById(`team-change-${index}`), amount, '20px', '10px');
  });
  count += classDiff;
  renderBatchControls();
  const effect = {kind:'team',idx:indices[0],amount:amount*indices.length,classDiff,oldCount,oldTotal,newTotal,rate:linkEnabled?linkPoints:0};
  const key=crypto.randomUUID();
  saveToStorage({...effect,inputAmount:amount,targets:indices.map(index=>teams[index].id)},undefined,key);
  if (!sharedMode) showQuickUndo(indices.map(i=>teams[i].name),teams[indices[0]].score-lastScoreChange.scores[indices[0]]);
  if (window.frameElement) {
    const chosenTeams = indices.map(i => teams[i]).filter(Boolean);
    const targets = [];
    chosenTeams.forEach((team, tIdx) => {
      if (Array.isArray(team.members) && team.members.length > 0) {
        team.members.forEach(m => targets.push({ id: m.id, name: m.name, avatarId: m.avatarId }));
      } else {
        targets.push({ id: team.id, name: team.name, avatarId: ((indices[tIdx] ?? tIdx) % 12) + 1 });
      }
    });
    const reason = chosenTeams.length === 1
      ? `${chosenTeams[0].name} 모둠 점수`
      : `${chosenTeams.map(t => t.name).join(', ')} 모둠 점수`;
    const fxItems = [{
      type: amount > 0 ? 'positive' : 'negative',
      delta: amount,
      reason,
      targets
    }];
    if (classDiff > 0) {
      fxItems.push({ type: 'egg', delta: classDiff, eggsNow: count, playEggSound: false });
    }
    window.frameElement.dispatchEvent(new CustomEvent('wb7-local-score-fx', { detail: { items: fxItems } }));
  } else {
    playSound(amount > 0 ? sounds.teamIncrease : sounds.teamDecrease,1,key);
  }
  presentScoreEffect(effect,key);
}

function resetConversion() {
  clearTabScorePreview();
  queuedConversions.length=0;
  conversionPlayer?.abort();
  conversionPlayer=null;
  progress.removeAttribute('data-converting');
  classFeedback.abort();
  classFeedback=new AbortController();
}

function waitForEffect(ms,signal) {
  return new Promise((resolve,reject)=>{
    signal.throwIfAborted();
    const abort=()=>{clearTimeout(timer);reject(signal.reason);};
    const timer=setTimeout(()=>{signal.removeEventListener('abort',abort);resolve();},ms);
    signal.addEventListener('abort',abort,{once:true});
  });
}

async function animateEffect(element,keyframes,options,signal) {
  signal.throwIfAborted();
  const duration=options.duration+(options.delay||0);
  if(!element.animate){await waitForEffect(duration,signal);return;}
  let animation;
  try{animation=element.animate(keyframes,options);}
  catch(error){
    console.warn('점수 효과를 간소화합니다:',error);
    await waitForEffect(duration,signal);
    return;
  }
  const abort=()=>animation.cancel();
  signal.addEventListener('abort',abort,{once:true});
  try{await animation.finished;}
  finally{signal.removeEventListener('abort',abort);animation.cancel();}
}

function renderProgress(value,rate) {
  progress.style.setProperty('--filled',String(value/rate));
  progress.setAttribute('aria-valuenow',value);
  progress.setAttribute('aria-valuetext',`${value}점 / ${rate}점`);
}

async function moveProgress(from,to,rate,signal) {
  renderProgress(from,rate);
  if(from!==to)await animateEffect(progress.firstElementChild,
    [{transform:`scaleX(${from/rate})`},{transform:`scaleX(${to/rate})`}],{duration:340,easing:'ease-in-out'},signal);
  renderProgress(to,rate);
}

function moveStar(node,flight,delay,signal) {
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const duration=680,start=performance.now()+delay;
    let frame,deadline;
    const cleanup=()=>{
      cancelAnimationFrame(frame);
      clearTimeout(deadline);
      signal.removeEventListener('abort',abort);
    };
    const finish=()=>{cleanup();resolve();};
    const abort=()=>{cleanup();reject(signal.reason);};
    function draw(now) {
      const elapsed=now-start;
      if (elapsed>=0) {
        const point=conversionStarPosition(flight.points,elapsed/duration);
        node.style.left=flight.from.x+point.x+'px';
        node.style.top=flight.from.y+point.y+'px';
        node.style.scale=point.scale;
        node.style.opacity=point.opacity;
      }
      if (elapsed>=duration) finish();
      else frame=requestAnimationFrame(draw);
    }
    signal.addEventListener('abort',abort,{once:true});
    frame=requestAnimationFrame(draw);
    // Hidden tabs can stop receiving frames. The score still needs to settle.
    deadline=setTimeout(finish,delay+duration+100);
  });
}

async function sendStars(rate,direction,signal) {
  const bar=progress.getBoundingClientRect();
  if(!bar.width){await waitForEffect(200,signal);return;}
  const score=numberElement.getBoundingClientRect();
  // Continuous bars do not draw individual divisions.
  const segments=rate<=20?rate:1;
  await Promise.all(Array.from({length:segments},async (_,index)=>{
    const flight=conversionStarFlight(bar,score,index,segments,direction<0);
    const node=document.createElement('span');
    node.className='score-conversion-star';
    node.textContent='★';
    node.setAttribute('aria-hidden','true');
    node.style.left=flight.from.x+'px';node.style.top=flight.from.y+'px';
    document.body.append(node);
    try{
      await moveStar(node,flight,Math.min(55,220/Math.max(1,segments-1))*index,signal);
    }finally{node.remove();}
  }));
}

function showClassDelta(delta,key) {
  renderClassNumber(displayedClassScore+delta);
  if(key)playSound(delta>0?sounds.mainIncrease:sounds.mainDecrease,1,key);
  const label=document.createElement('span');
  label.className=delta>0?'class-score-delta gain':'class-score-delta loss';
  label.textContent=(delta>0?'+':'−')+Math.abs(delta);
  label.setAttribute('aria-hidden','true');
  const {left,top,width}=numberElement.getBoundingClientRect();
  label.style.left=(left+width/2)+'px';
  label.style.top=Math.max(0,top-12)+'px';
  document.body.append(label);
  const {signal}=classFeedback;
  const color=getComputedStyle(label).color;
  const baseColor=getComputedStyle(numberElement).color;
  void Promise.all([
    animateEffect(label,[
      {opacity:1,transform:'translate(0, 0)'},
      {opacity:1,transform:'translate(0, 0)',offset:.55},
      {opacity:0,transform:'translate(0, -20px)'}
    ],{duration:750,fill:'both'},signal),
    animateEffect(numberElement,[
      {transform:'scale(1)',color},{transform:'scale(1.2)',color},{transform:'scale(1)',color:baseColor}
    ],{duration:200},signal)
  ]).catch(error=>{
    if(!signal.aborted)console.warn('점수 증감 효과 재생 실패:',error);
  }).finally(()=>label.remove());
}

function collectPendingConversions(group) {
  for(let next=queuedConversions[0];next;next=queuedConversions[0]){
    const merged=mergeTeamEffects(group.effect,next.effect);
    if(!merged)break;
    queuedConversions.shift();
    group={effect:merged,audible:group.audible||next.audible};
  }
  return group;
}

function presentScoreEffect(effect,audible=false) {
  if(!['class','team'].includes(effect?.kind) || !Number.isSafeInteger(effect.oldCount)){
    resetConversion();renderClassNumber(count);updateScoreProgress();return;
  }
  if(effect.kind==='class'){
    showClassDelta(effect.classDiff,audible);
    return;
  }
  queuedConversions.push({effect,audible});
  if(conversionPlayer)return;
  const player=new AbortController();
  conversionPlayer=player;
  const {signal}=player;
  void (async()=>{
    try{
      while(queuedConversions.length){
        let group=queuedConversions.shift();
        const rate=group.effect.rate;
        if(!rate)continue;
        // A brief collection window lets rapid button presses share one visual update.
        await waitForEffect(120,signal);
        group=collectPendingConversions(group);
        let frame=conversionFrame(group.effect.oldTotal,group.effect.newTotal,rate);
        await moveProgress(frame.from,frame.to,rate,signal);
        if(!frame.delta)continue;
        progress.setAttribute('data-converting','');
        await waitForEffect(300,signal);
        await sendStars(rate,frame.delta,signal);
        // Include same-direction input received during the star animation.
        group=collectPendingConversions(group);
        frame=conversionFrame(group.effect.oldTotal,group.effect.newTotal,rate);
        progress.removeAttribute('data-converting');
        showClassDelta(frame.delta,group.audible);
        if(frame.delta<0)await moveProgress(rate,frame.rest,rate,signal);
        else if(frame.rest)await moveProgress(0,frame.rest,rate,signal);
        else renderProgress(0,rate);
        await waitForEffect(320,signal);
      }
    }catch(error){
      if(!signal.aborted){
        queuedConversions.length=0;
        console.error('점수 환산 연출 실패:',error);
      }
    }finally{
      if(conversionPlayer===player){
        conversionPlayer=null;
        progress.removeAttribute('data-converting');
        if (tabScorePreview) {
          const {oldCount,classDiff,newTotal,rate}=tabScorePreview.effect;
          renderClassNumber(oldCount+classDiff);
          renderProgress(scoreRemainder(newTotal,rate),rate);
        } else {
          renderClassNumber(count);updateScoreProgress();
        }
      }
    }
  })();
}

function openManagementModal() {
  setSettingsOpen(false);
  syncFromStorage();
  managementBase = sharedMode ? structuredClone(sharedScore.state) : undefined;
  document.getElementById('manage-main-score').value = count;
  const list = document.getElementById('team-management-list'); list.innerHTML = '';
  teams.forEach(team => {
    const item = document.createElement('div'); item.className = 'team-manage-item';
    item.innerHTML = '<input type="text" class="manage-input manage-name" maxlength="20"> <input type="number" class="manage-input manage-score"> <button type="button" class="delete-team-btn" aria-label="모둠 삭제">삭제</button>';
    if (team.id) item.dataset.teamId = team.id;
    item.querySelector('.manage-name').value = team.name;
    item.querySelector('.manage-score').value = team.score;
    list.appendChild(item);
  });
  managementModal.style.display = 'flex';
  scoreOverlayState(true);
  document.getElementById('manage-main-score').focus();
}
function closeAndSaveManagement() {
  syncFromStorage();
  const newMain = parseInt(document.getElementById('manage-main-score').value, 10);
  const nextCount = Number.isNaN(newMain) ? managementBase?.count??count : Math.max(minScore, Math.min(newMain, maxScore));
  const newTeams = [];
  document.querySelectorAll('#team-management-list .team-manage-item').forEach(item => {
    let score = parseInt(item.querySelector('.manage-score').value, 10) || 0;
    newTeams.push({
      id:item.dataset.teamId || crypto.randomUUID(),
      name: item.querySelector('.manage-name').value.trim() || `모둠 ${newTeams.length + 1}`,
      score: Math.max(minScore, Math.min(score, maxScore))
    });
  });
  if (sharedMode && nextCount === count && JSON.stringify(newTeams) === JSON.stringify(teams)) {
    closeManagementModal();
    return;
  }
  const sameTeams = newTeams.length === teams.length && newTeams.every((team, index) => team.name === teams[index].name);
  if (!sameTeams) {
    lastScoreChange = null;
    selectedTeams.clear();
  } else if (nextCount !== count || newTeams.some((team, index) => team.score !== teams[index].score)) {
    recordScoreChange();
  }
  resetConversion();
  count = nextCount;
  teams = newTeams;
  renderClassNumber(count);
  renderTeams(); saveToStorage(null,managementBase);
  closeManagementModal(); playSound(sounds.confirm);
}
function scoreModalState(open) {
  document.body.classList.toggle('score-modal-open',open);
  window.frameElement?.dispatchEvent(new CustomEvent('score-management-modal',{detail:open}));
}
function scoreOverlayState(open) {
  document.getElementById('score-surface').inert=open;
  scoreModalState(open);
}
function closeManagementModal() {
  managementModal.style.display = 'none';
  scoreOverlayState(false);
}
document.getElementById('team-management-list').addEventListener('click', e => {
  if (e.target.classList.contains('delete-team-btn')) e.target.closest('.team-manage-item').remove();
});
document.getElementById('add-team-btn').addEventListener('click', () => {
  const list = document.getElementById('team-management-list');
  const item = document.createElement('div'); item.className = 'team-manage-item';
  item.innerHTML = '<input type="text" class="manage-input manage-name" maxlength="20"> <input type="number" class="manage-input manage-score" value="0"> <button type="button" class="delete-team-btn" aria-label="모둠 삭제">삭제</button>';
  item.querySelector('.manage-name').value = `모둠 ${list.children.length + 1}`;
  list.appendChild(item); item.querySelector('.manage-name').focus();
});

function validLinkPoints(value) { return Number.isSafeInteger(value) && value >= 1; }
function renderLinkSettings() {
  linkMode.checked = linkEnabled;
  linkInput.value = linkPoints;
  linkRule.hidden = !linkEnabled;
}
function updateScoreProgress() {
  const remainder = scoreRemainder(totalTeamScore(),linkPoints);
  progress.hidden = !linkEnabled;
  progress.style.setProperty('--division', `${100 / linkPoints}%`);
  progress.toggleAttribute('data-continuous', linkPoints === 1 || linkPoints > 20);
  progress.setAttribute('aria-valuemax', linkPoints);
  if(linkEnabled)renderProgress(remainder,linkPoints);
  progress.title = `모둠 ${linkPoints}점 = 학급 1점`;
}
function setScoreLink(enabled, points) {
  syncFromStorage();
  if (!validLinkPoints(points)) {
    renderLinkSettings();
    return;
  }
  if (enabled === linkEnabled && points === linkPoints) return;
  resetConversion();
  linkEnabled = enabled;
  linkPoints = points;
  renderClassNumber(count);
  if (lastScoreChange) lastScoreChange.key = null;
  renderLinkSettings();
  updateScoreProgress();
  saveToStorage();
}
linkMode.onchange = () => setScoreLink(linkMode.checked, linkPoints);
linkInput.onchange = () => setScoreLink(linkEnabled, linkInput.valueAsNumber);
selectAllButton.onclick = () => {
  syncFromStorage();
  if (selectedTeams.size) selectedTeams.clear();
  else teams.forEach((_, index) => selectedTeams.add(index));
  renderBatchControls();
};
const scoreBackground = '.container, #display-area, #top-row, #class-area, .main-scoreboard, #bottom-row, #team-viewport, #scoreboard, #batch-score';
document.querySelector('.container').addEventListener('click', event => {
  if (!selectedTeams.size || !event.target.matches(scoreBackground)) return;
  selectedTeams.clear();
  renderBatchControls();
});
undoButton.onclick = undoScore;
batchDelta.oninput = updateBatchButton;
document.getElementById('batch-reset').onclick=()=>{
  batchDelta.value='0';updateBatchButton();batchDelta.focus();
};
for (const [id, delta] of [['batch-up', 1], ['batch-down', -1]]) {
  document.getElementById(id).onclick = () => {
    batchDelta.value = (batchDelta.valueAsNumber || 0) + delta;
    updateBatchButton();
  };
}
batchForm.onsubmit = event => {
  event.preventDefault();
  syncFromStorage();
  const indices=[...selectedTeams].sort((a,b)=>a-b);
  const amount=batchDelta.valueAsNumber;
  changeTeamScores(indices,amount,`batch:${indices.join(',')}:${amount}`);
};

document.getElementById('main-increase-btn').onclick = increment;
document.getElementById('main-decrease-btn').onclick = decrement;
document.getElementById('reset-main-btn').onclick = () => {
  document.getElementById('manage-main-score').value = 0;
};
document.getElementById('reset-teams-btn').onclick = () => {
  managementModal.querySelectorAll('.manage-score').forEach(input => { input.value = 0; });
};
document.getElementById('open-management-modal-btn').onclick = openManagementModal;
document.getElementById('save-management-btn').onclick = closeAndSaveManagement;
document.getElementById('close-management-btn').onclick = closeManagementModal;
document.getElementById('open-goal-modal-btn').onclick = ()=>{setSettingsOpen(false);syncFromStorage();goalUI.openSettings();};
function setSettingsOpen(open) {
  if (settingsPanel.open === open) return;
  settingsPanel.inert = !open;
  settingsToggleBtn.setAttribute('aria-expanded', String(open));
  scoreModalState(open);
  if (open) settingsPanel.showModal();
  else {
    settingsPanel.close();
    settingsToggleBtn.focus();
  }
}
settingsToggleBtn.onclick = () => setSettingsOpen(true);
document.getElementById('close-score-settings').onclick = () => setSettingsOpen(false);
settingsPanel.addEventListener('cancel',event=>{
  event.preventDefault();
  setSettingsOpen(false);
});
settingsPanel.addEventListener('click',event=>{
  if (event.target !== settingsPanel) return;
  const rect = settingsPanel.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
    setSettingsOpen(false);
  }
});
// 활성 탭 단축키: 1~9, 0은 모둠 1~10; Shift+숫자는 -1; 위/아래는 학급 ±1.
document.addEventListener('keydown', e => {
  if (e.ctrlKey || e.altKey || e.metaKey || e.isComposing || e.repeat) return;

  // 입력란과 관리 화면에서는 점수가 의도치 않게 바뀌지 않도록 합니다.
  const target = e.target;
  if (target instanceof Element &&
      (target.closest('input, textarea, select, [contenteditable]') || target.isContentEditable)) return;
  if (document.getElementById('team-delete-dialog').open || getComputedStyle(teamSetupModal).display !== 'none' ||
      getComputedStyle(managementModal).display !== 'none' ||
      getComputedStyle(goalManagementView).display !== 'none' ||
      settingsPanel.open || pursuitEditor.open ||
      document.body.classList.contains('goal-active')) return;

  if (!e.shiftKey && (e.code === 'ArrowUp' || e.key === '+')) {
    e.preventDefault();
    increment();
    return;
  }
  if (!e.shiftKey && (e.code === 'ArrowDown' || e.key === '-')) {
    e.preventDefault();
    decrement();
    return;
  }
  // '+'는 대개 Shift+Equal로 입력되므로 기존 '+' 단축키도 유지합니다.
  if (e.key === '+') {
    e.preventDefault();
    increment();
    return;
  }

  // Shift+Digit1은 e.key가 '!'가 될 수 있으므로 물리적 키인 e.code를 사용합니다.
  const match = /^Digit([0-9])$/.exec(e.code);
  if (!match) return;
  const digit = Number(match[1]);
  const teamIndex = digit === 0 ? 9 : digit - 1;
  if (teamIndex >= teams.length) return;

  e.preventDefault();
  changeTeamScore(teamIndex, e.shiftKey ? -step : step);
});
window.addEventListener('load', () => {
  loadFromStorage();
  updatePursuitAlert({count,teams,goalSystem});
  localBaseline={count,teams:structuredClone(teams)};
  renderCurrentState();
  initialized = true;
  syncFromStorage();
  seedFromCr2IndexedDbIfNeeded();
  if (window.parent !== window) window.frameElement?.dispatchEvent(new Event('score-sync-ready'));
});

document.getElementById('create-teams-btn').onclick=showTeamSetupModal;
document.getElementById('cancel-team-setup').onclick=hideTeamSetupModal;
document.getElementById('confirm-team-setup').onclick=createTeams;

document.getElementById('close-team-setup').onclick=hideTeamSetupModal;
document.getElementById('close-management-dialog').onclick=closeManagementModal;

const maximizeScore = document.getElementById('score-maximize');
maximizeScore.hidden = !window.frameElement;
maximizeScore.onclick = ()=>window.frameElement?.dispatchEvent(new Event('score-toggle-full'));
function setMaximizeState(full) {
  const label=full?'분할 화면으로 돌아가기':'전체 화면';
  maximizeScore.setAttribute('aria-pressed',String(full));
  maximizeScore.setAttribute('aria-label',label);
  maximizeScore.title=label;
}
window.frameElement?.addEventListener('score-full-changed',event=>setMaximizeState(event.detail));
setMaximizeState(window.frameElement?.dataset.scoreFull==='true');

for (const dialog of document.querySelectorAll('dialog')) {
  dialog.addEventListener('cancel',event=>event.preventDefault());
}

wireTooltips();
