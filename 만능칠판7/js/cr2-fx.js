// 만능칠판7 점수 피드백 이펙트 플레이어 — 클래스레볼루션2 및 내장 온도계 점수 부여 시 풀스크린 피드백 연출
const FX_CHANNEL_NAME = 'cr2-wb7-fx-v1';
const FX_LS_KEY = 'cr2_wb7_fx_v1';

const fxSounds = {
  plusBig: './fx/Plus2.MP3',
  minusBig: './fx/Minus2.MP3',
  successBig: './fx/Success orinal.MP3',
  eggDown: './score/Sound/Egg down.MP3',
  eggUp: './score/Sound/Egg up.MP3',
};

let cr2AssetsBase = '../클래스레볼루션2/assets';
let avatarBaseChecked = false;
const fxQueue = [];
let fxPlaying = false;
let fxTimer = null;
let fxStepTimers = [];
let lastHandledPacketId = '';

function padAvatarId(num) {
  const n = Math.max(1, Math.min(70, Number(num) || 1));
  return String(n).padStart(3, '0');
}

function getStillAvatarUrl(avatarId) {
  return `${cr2AssetsBase}/avatars/still/avatar_${padAvatarId(avatarId)}_000.png`;
}

function getFxAvatarUrl(avatarId) {
  return `${cr2AssetsBase}/avatars/fx/avatar_${padAvatarId(avatarId)}_400.png`;
}

/** 배포 경로(../클래스레볼루션2/assets) 또는 로컬 개발 경로(../class123-web/assets) 자동 판별 */
function detectCr2AssetsBase() {
  if (avatarBaseChecked) return;
  avatarBaseChecked = true;
  const probe = new Image();
  probe.onerror = () => {
    cr2AssetsBase = '../class123-web/assets';
  };
  probe.src = '../클래스레볼루션2/assets/avatars/still/avatar_001_000.png';
}

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function playFxAudio(key, muted = false) {
  if (muted) return;
  const src = fxSounds[key];
  if (!src) return;
  try {
    const audio = new Audio(src);
    audio.volume = 0.9;
    audio.play().catch(() => {});
  } catch {}
}

function clearStepTimers() {
  for (const id of fxStepTimers) clearTimeout(id);
  fxStepTimers = [];
}

function scheduleStep(fn, delay) {
  const id = setTimeout(fn, delay);
  fxStepTimers.push(id);
  return id;
}

function ensureStageEl() {
  let el = document.getElementById('wb7-fx-stage');
  if (!el) {
    el = document.createElement('div');
    el.id = 'wb7-fx-stage';
    el.className = 'wb7-fx-stage';
    el.hidden = true;
    document.body.appendChild(el);
  }
  return el;
}

export function enqueueWb7FxItems(items, { muted = false } = {}) {
  if (!Array.isArray(items) || items.length === 0) return;
  detectCr2AssetsBase();
  for (const item of items) {
    if (item && typeof item === 'object' && item.type) {
      fxQueue.push({ ...item, muted });
    }
  }
  runNextWb7Fx();
}

function runNextWb7Fx() {
  if (fxPlaying || fxQueue.length === 0) return;
  const item = fxQueue.shift();
  const stage = ensureStageEl();

  fxPlaying = true;
  clearTimeout(fxTimer);
  clearStepTimers();
  stage.hidden = false;
  stage.className = 'wb7-fx-stage';

  let duration = 2600;

  if (item.type === 'positive') {
    stage.classList.add('fx-positive');
    const perStudent = Math.abs(Math.trunc(Number(item.delta) || 1));
    const allTargets = Array.isArray(item.targets) && item.targets.length > 0
      ? item.targets
      : [{ id: 'cls', name: '우리반', avatarId: 1 }];
    const count = allTargets.length;
    const N = Math.max(1, count);
    const needsScroll = count > 10;
    const initialVisible = Math.min(10, N);
    const appearStep = initialVisible > 1 ? Math.min(0.10, 0.45 / (initialVisible - 1)) : 0;
    playFxAudio('plusBig', item.muted);
    const cheers = ['열심히 한 보람이 있네요', '참 잘했어요', '정말 멋져요'];
    const cheerText = cheers[count % cheers.length];
    const isCompact = count >= 6;

    stage.innerHTML = `
      <div class="fx-heading">
        <div class="fx-medal-wrap">
          <div class="fx-wing-l" aria-hidden="true"></div>
          <div class="fx-wing-r" aria-hidden="true"></div>
          <div class="fx-medal-disc">
            <div class="fx-medal-star"></div>
          </div>
          <div class="fx-medal-spark s1" aria-hidden="true"></div>
          <div class="fx-medal-spark s2" aria-hidden="true"></div>
        </div>
        <div class="fx-score-banner">
          <strong class="fx-score-total">+${perStudent}점</strong>
        </div>
        <h2 class="fx-reason-title">${escHtml(item.reason || '으쓱 상점')}</h2>
      </div>
      <div class="fx-actors-viewport ${needsScroll ? 'is-scrolling' : ''}">
        <div class="fx-actors-row ${isCompact ? 'is-compact' : ''} ${needsScroll ? 'is-marquee-track' : ''}">
          ${allTargets.map((t, idx) => `
            <div class="fx-actor-card" data-actor-idx="${idx}" style="--flip-delay:${(2.10 + Math.min(idx, 9) * appearStep).toFixed(3)}s;">
              <div class="avatar-fx-sprite fx-actor-anim" style="background-image:url('${getFxAvatarUrl(t.avatarId)}')"></div>
              <span class="fx-actor-name">${escHtml(t.name)}</span>
            </div>
          `).join('')}
        </div>
      </div>
      <div class="fx-bottom-cheer">
        <div class="fx-cheer-pill">" ${cheerText} "</div>
        <div class="fx-mascot fx-positive-mascot" aria-hidden="true"></div>
      </div>
    `;

    const cards = [...stage.querySelectorAll('.fx-actor-card')];
    duration = 4500;
    if (needsScroll) {
      const viewportEl = stage.querySelector('.fx-actors-viewport');
      const trackEl = stage.querySelector('.fx-actors-row');
      scheduleStep(() => {
        if (!viewportEl || !trackEl) return;
        const dist = Math.max(0, trackEl.scrollWidth - viewportEl.clientWidth);
        if (dist > 0) {
          trackEl.style.transition = 'transform 1.60s cubic-bezier(0.25, 0.08, 0.25, 1)';
          trackEl.style.transform = `translate3d(-${dist}px, 0, 0)`;
        }
      }, 2650);
      const hiStep = N > 1 ? 1500 / (N - 1) : 0;
      cards.forEach((card, idx) => {
        const startAt = Math.round(2700 + idx * hiStep);
        scheduleStep(() => card.classList.add('is-white-flash'), startAt);
        scheduleStep(() => card.classList.remove('is-white-flash'), startAt + 140);
      });
    } else {
      const hi1Step = N > 1 ? Math.min(110, 380 / (N - 1)) : 0;
      const hi2Step = N > 1 ? Math.min(100, 340 / (N - 1)) : 0;
      cards.forEach((card, idx) => {
        const startAt = Math.round(3000 + idx * hi1Step);
        scheduleStep(() => card.classList.add('is-white-flash'), startAt);
        scheduleStep(() => card.classList.remove('is-white-flash'), startAt + 140);
      });
      cards.forEach((card, idx) => {
        const startAt = Math.round(3850 + idx * hi2Step);
        scheduleStep(() => card.classList.add('is-white-flash'), startAt);
        scheduleStep(() => card.classList.remove('is-white-flash'), startAt + 140);
      });
    }
  } else if (item.type === 'negative') {
    stage.classList.add('fx-negative');
    const perStudent = Math.abs(Math.trunc(Number(item.delta) || 1));
    const allTargets = Array.isArray(item.targets) && item.targets.length > 0
      ? item.targets
      : [{ id: 'cls', name: '우리반', avatarId: 1 }];
    const count = allTargets.length;
    const N = Math.max(1, count);
    const needsScroll = count > 10;
    const initialVisible = Math.min(10, N);
    const appearStep = initialVisible > 1 ? Math.min(0.10, 0.45 / (initialVisible - 1)) : 0;
    playFxAudio('minusBig', item.muted);
    const warns = ['고쳐주세요', '다음엔 잘 해봐요'];
    const warnText = warns[count % warns.length];
    const isCompact = count >= 6;

    stage.innerHTML = `
      <div class="fx-storm-rain" aria-hidden="true">
        <div class="fx-storm-rain-sprite r1"></div>
        <div class="fx-storm-rain-sprite r2"></div>
        <div class="fx-storm-rain-sprite r3"></div>
      </div>
      <div class="fx-storm-clouds" aria-hidden="true">
        <div class="fx-storm-cloud-main"></div>
      </div>
      <div class="fx-heading">
        <div class="fx-storm-badge-wrap" aria-hidden="true"></div>
        <div class="fx-score-banner">
          <strong class="fx-score-total">-${perStudent}점</strong>
        </div>
        <h2 class="fx-reason-title">${escHtml(item.reason || '머쓱 감점')}</h2>
      </div>
      <div class="fx-actors-viewport ${needsScroll ? 'is-scrolling' : ''}">
        <div class="fx-actors-row ${isCompact ? 'is-compact' : ''} ${needsScroll ? 'is-marquee-track' : ''}">
          ${allTargets.map((t, idx) => `
            <div class="fx-actor-card" data-actor-idx="${idx}" style="--flip-delay:${(1.12 + Math.min(idx, 9) * appearStep).toFixed(3)}s;">
              <img class="fx-still-img fx-actor-still" src="${getStillAvatarUrl(t.avatarId)}" alt="${escHtml(t.name)}">
              <span class="fx-actor-name">${escHtml(t.name)}</span>
            </div>
          `).join('')}
        </div>
      </div>
      <div class="fx-bottom-cheer">
        <div class="fx-cheer-pill">" ${warnText} "</div>
        <div class="fx-mascot fx-negative-mascot" aria-hidden="true"></div>
      </div>
    `;

    const cards = [...stage.querySelectorAll('.fx-actor-card')];
    duration = 4000;
    if (needsScroll) {
      const viewportEl = stage.querySelector('.fx-actors-viewport');
      const trackEl = stage.querySelector('.fx-actors-row');
      scheduleStep(() => {
        if (!viewportEl || !trackEl) return;
        const dist = Math.max(0, trackEl.scrollWidth - viewportEl.clientWidth);
        if (dist > 0) {
          trackEl.style.transition = 'transform 2.00s cubic-bezier(0.25, 0.08, 0.25, 1)';
          trackEl.style.transform = `translate3d(-${dist}px, 0, 0)`;
        }
      }, 1700);
      const hiStep = N > 1 ? 1850 / (N - 1) : 0;
      cards.forEach((card, idx) => {
        const startAt = Math.round(1750 + idx * hiStep);
        scheduleStep(() => card.classList.add('is-white-flash'), startAt);
        scheduleStep(() => card.classList.remove('is-white-flash'), startAt + 160);
      });
    } else {
      const hiStep = N > 1 ? Math.min(150, 620 / (N - 1)) : 0;
      cards.forEach((card, idx) => {
        const startAt = Math.round(2050 + idx * hiStep);
        scheduleStep(() => card.classList.add('is-white-flash'), startAt);
        scheduleStep(() => card.classList.remove('is-white-flash'), startAt + 175);
      });
      cards.forEach((card, idx) => {
        const startAt = Math.round(3000 + idx * hiStep);
        scheduleStep(() => card.classList.add('is-white-flash'), startAt);
        scheduleStep(() => card.classList.remove('is-white-flash'), startAt + 175);
      });
    }
  } else if (item.type === 'egg' || item.type === 'egg-minus') {
    const isMinus = item.type === 'egg-minus' || Number(item.delta) < 0;
    stage.classList.add('fx-egg');
    duration = isMinus ? 1800 : 2500;
    if (item.playEggSound) {
      playFxAudio(isMinus ? 'eggDown' : 'eggUp', item.muted);
    }
    const absDelta = Math.abs(Math.trunc(Number(item.delta) || 1));
    stage.innerHTML = `
      <div class="fx-winged-egg-wrap">
        <div class="fx-egg-wing is-left" aria-hidden="true"></div>
        <div class="fx-egg-wing is-right" aria-hidden="true"></div>
        <div class="fx-egg-body">
          <span>${escHtml(item.eggsNow)}</span>
        </div>
      </div>
      <div class="fx-egg-caption ${isMinus ? 'is-minus' : ''}">
        ${isMinus ? `황금알 ${absDelta}개가<br>차감되었습니다` : `황금알 ${absDelta}개를<br>획득했습니다!`}
      </div>
    `;
  } else if (item.type === 'goal') {
    stage.classList.add('fx-goal');
    playFxAudio('successBig', item.muted);
    duration = 5200;
    stage.innerHTML = `
      <div class="fx-goal-circle-wrap">
        <div class="fx-goal-circle">
          <div class="fx-goal-coin-wrap">
            <div class="fx-goal-spark s1" aria-hidden="true"></div>
            <div class="fx-goal-spark s2" aria-hidden="true"></div>
            <div class="fx-goal-spark s3" aria-hidden="true"></div>
            <div class="fx-goal-big-coin" aria-hidden="true"></div>
          </div>
          <div class="fx-goal-label">황금알 목표 달성!!!</div>
          <div class="fx-goal-reward-name">${escHtml(item.goal?.reward || '우리 반 보상')}</div>
          <div class="fx-goal-big-egg">
            <span>${escHtml(item.goal?.targetEggs ?? item.eggsNow ?? '')}</span>
          </div>
        </div>
      </div>
    `;
  }

  const finish = () => {
    clearTimeout(fxTimer);
    clearStepTimers();
    stage.onclick = null;
    stage.hidden = true;
    fxPlaying = false;
    runNextWb7Fx();
  };

  stage.onclick = finish;
  fxTimer = setTimeout(finish, duration);
}

/** 만능칠판7 부팅 시 점수 피드백 수신기(클래스레볼루션2 원격 + 내장 온도계 직접 부여) 연결 */
export function wireWb7ScoreFeedback(scoreFrame) {
  detectCr2AssetsBase();

  const handlePacket = (packet) => {
    if (!packet || !Array.isArray(packet.items) || !packet.items.length) return;
    if (packet.id && packet.id === lastHandledPacketId) return;
    if (packet.timestamp && Date.now() - packet.timestamp > 15000) return;
    lastHandledPacketId = packet.id || '';
    enqueueWb7FxItems(packet.items, { muted: Boolean(packet.mutedOnSameDevice) });
  };

  if (typeof BroadcastChannel !== 'undefined') {
    try {
      const ch = new BroadcastChannel(FX_CHANNEL_NAME);
      ch.onmessage = (ev) => handlePacket(ev.data);
    } catch {}
  }

  window.addEventListener('storage', (ev) => {
    if (ev.key === FX_LS_KEY && ev.newValue) {
      try {
        handlePacket(JSON.parse(ev.newValue));
      } catch {}
    }
  });

  if (scoreFrame) {
    scoreFrame.addEventListener('wb7-local-score-fx', (ev) => {
      const items = ev.detail?.items;
      if (Array.isArray(items) && items.length > 0) {
        enqueueWb7FxItems(items, { muted: false });
      }
    });
  }
}
