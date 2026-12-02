// 외부 만능칠판(class_score/만능칠판-test) 연결 브리지 — 내장 만능칠판 제거 후 독립 테스트버전 연결
import { showToast } from './effects.js';

const WB_TEST_REL_URL = '../만능칠판-test/index.html';
const WB_WINDOW_NAME = 'class_score_whiteboard_test';
const WB_PENDING_KEY = 'cr2_wb_pending_images_v1';
const WB_BRIDGE_CHANNEL = 'cr2-wb-bridge-v1';

let wbWindowRef = null;

/** 복사된 외부 만능칠판(만능칠판-test) 열기 또는 포커스 */
export function openExternalWhiteboard(hashSuffix = '') {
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

/** 과제 모듈에서 개별/다중/전체 학생 과제 이미지를 외부 만능칠판(만능칠판-test)으로 즉시 전송 */
export function sendImagesToWhiteboard(items) {
  if (!Array.isArray(items) || items.length === 0) return;
  try {
    localStorage.setItem(WB_PENDING_KEY, JSON.stringify(items));
  } catch (err) {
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
