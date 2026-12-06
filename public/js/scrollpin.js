/**
 * 页面纵向位置复位（v2.30.0）
 * ---------------------------------------------------------------
 * 背景：模拟交易板块每 15 秒把面板整块 innerHTML 重绘一次。内容先变矮（占位 / 少一行）
 * 再变高时，浏览器会把 window.scrollY 夹小；而 html{scroll-behavior:smooth} 又让
 * window.scrollTo() 变成动画，谁最后写谁生效 —— 结果就是「停在页面底部时，每次自动
 * 刷新页面往上跳一截」。
 *
 * 用法（成对出现，可嵌套）：
 *   beginPageScrollPin();   // 最外层记一次真实位置，嵌套调用只计数
 *   ...重绘 DOM...
 *   endPageScrollPin();     // 计数回到 0 时把位置写回去（instant，不是动画）
 *
 * 只在目标视图可见时还原（避免切到别的板块后还被拽回原来的位置），
 * 并且用户正在触摸 / 滚轮 / 键盘操作时不做「下一帧补正」。
 */

const state = {
  target: null,
  depth: 0,
  at: 0,
  userAt: 0,
  bound: false,
  viewSelector: '#view-paper',
};

function winY() {
  if (typeof window === 'undefined') return 0;
  const y = Number(window.scrollY);
  if (Number.isFinite(y)) return y;
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  return Number((root && root.scrollTop) || 0) || 0;
}

function bindInputIntent() {
  if (state.bound || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  state.bound = true;
  const mark = () => { state.userAt = Date.now(); };
  for (const evt of ['touchstart', 'touchmove', 'wheel', 'keydown', 'mousedown']) {
    try { window.addEventListener(evt, mark, { passive: true }); } catch { /* 老环境忽略 */ }
  }
}

/** 还原是否生效：目标视图必须还在前台 */
function viewVisible() {
  if (typeof document === 'undefined') return false;
  const view = document.querySelector(state.viewSelector);
  if (!view) return true; // 没有这个视图时不做可见性约束（单元测试/其它页面）
  return view.classList.contains('is-active');
}

/** 立即写回（临时关掉 html{scroll-behavior:smooth}，避免又变成动画被别人覆盖） */
function scrollToInstant(top) {
  if (typeof window === 'undefined') return;
  const target = Math.max(0, Number(top) || 0);
  const root = typeof document !== 'undefined' ? document.documentElement : null;
  const prev = root ? root.style.scrollBehavior : '';
  if (root) root.style.scrollBehavior = 'auto';
  try {
    if (typeof window.scrollTo === 'function') window.scrollTo(Number(window.scrollX) || 0, target);
  } catch { /* 不支持就放弃 */ } finally {
    if (root) root.style.scrollBehavior = prev || '';
  }
}

export function beginPageScrollPin() {
  // 嵌套过深、或上一次重绘抛异常没配对（超过 5 秒还没 end）时重新开始计数，
  // 否则页面位置会永远停在「嵌套中」而再也不还原。
  if (state.depth >= 8) state.depth = 0;
  if (state.depth > 0 && Date.now() - state.at > 5000) state.depth = 0;
  state.depth += 1;
  state.at = Date.now();
  if (state.depth === 1) {
    bindInputIntent();
    state.target = winY();
  }
  return state.target;
}

export function endPageScrollPin() {
  state.depth = Math.max(0, state.depth - 1);
  if (state.depth === 0) applyPageScrollPin();
}

export function applyPageScrollPin() {
  if (state.target === null) return;
  const target = state.target;
  const apply = () => {
    if (!viewVisible()) return;
    if (Math.abs(winY() - target) > 0.5) scrollToInstant(target);
  };
  // 同步补一次：DOM 刚换完、还没绘制，这里修回来用户看不到跳动
  apply();
  const settle = () => {
    if (Date.now() - state.userAt < 400) return; // 用户正在滑，别抢
    apply();
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      settle();
      requestAnimationFrame(settle);
    });
  }
}

/** 切板块 / 进详情弹窗时把记住的位置作废，避免之后误还原 */
export function resetPageScrollPin() {
  state.target = null;
  state.depth = 0;
}

/** 测试用 */
export function _state() {
  return { ...state };
}
