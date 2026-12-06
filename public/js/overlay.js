/* 弹层（overlay）挂载 —— v2.29.0
   ---------------------------------------------------------------
   以前 mountOverlay / pushOverlay / topLayer 是 app.js 的模块内函数，
   视图模块（public/js/views/*.js）拿不到。v2.27.0 的「改单」因此一点就抛
   `ReferenceError: pushOverlay is not defined`（弹窗打不开、也没有任何提示）。
   这里把这三个纯 DOM 函数独立成模块，app.js 与各视图共用同一份实现；
   关闭路径仍留在 app.js 的 closeOverlay()——它还要清 state、退 hash、释放滚动锁。 */
import { $, $$ } from './dom.js?v=2.30.0';

/** 新建弹层基座：会顶掉之前的所有叠加层（多个弹窗互跳时避免残留） */
export function mountOverlay(html, className = '') {
  const root = $('#overlayRoot');
  if (!root) return null;
  root.innerHTML = `<div class="overlay ${className}">${html}</div>`;
  document.body.style.overflow = 'hidden';
  return $('.overlay', root);
}

/**
 * 在当前弹窗之上叠一层，**不销毁下层**。
 * v2.7.0 修复：个股详情里点「基本面 / 龙虎榜」「个股资讯」原来走 mountOverlay，
 * 会直接把 #overlayRoot 的 innerHTML 换掉——个股详情被销毁，关掉抽屉后回不到个股。
 * 改成叠加层后，上层关闭只移除自己，下层（个股详情/基金详情…）原样保留。
 * 返回上层元素，调用方应基于它做作用域查询（如 overlay.querySelector('.drawer')），
 * 否则 $('.drawer') 之类可能命中下层。
 */
export function pushOverlay(html, className = '') {
  const root = $('#overlayRoot');
  if (!root) return null;
  const el = document.createElement('div');
  el.className = `overlay overlay-layer ${className}`.trim();
  el.innerHTML = html;
  root.appendChild(el);
  document.body.style.overflow = 'hidden';
  return el;
}

/** 当前最上层的叠加层（没有则返回 null） */
export function topLayer() {
  const root = $('#overlayRoot');
  if (!root) return null;
  const layers = $$('.overlay-layer', root);
  return layers.length ? layers[layers.length - 1] : null;
}
