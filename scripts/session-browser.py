"""隔离自选页的浏览器计时。由 session-profile.mjs --browser 通过标准输入传临时凭据。"""
import json
import os
import re
import sys

from playwright.sync_api import sync_playwright

# 只观察渲染产生的摘要，不逐次扫描 200 行。下一次绘制后的动画帧是显示耗时的近似值。
OBSERVER = r"""
(() => {
  const sample = window.__watchSample = {longTasks:0, blockingMs:0, longestMs:0, updates:0};
  const started = new Set();
  const mark = key => {
    if (started.has(key)) return;
    started.add(key);
    requestAnimationFrame(() => requestAnimationFrame(() => {
      sample[key] = Math.round(performance.now());
    }));
  };
  if (PerformanceObserver.supportedEntryTypes.includes('longtask')) {
    sample.longTasksSupported = true;
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        sample.longTasks++;
        sample.blockingMs += Math.round(Math.max(0,entry.duration-50));
        sample.longestMs = Math.max(sample.longestMs,Math.round(entry.duration));
      }
    }).observe({entryTypes:['longtask']});
  }
  document.addEventListener('DOMContentLoaded', () => {
    const target = document.querySelector('#watchTable');
    if (!target) return;
    const read = () => {
      const line = target.querySelector('.watch-coverage')?.textContent || '';
      const match = line.match(/已评分\s+(\d+)\/(\d+)/);
      if (!match || !line.includes('上次取数')) return;
      sample.updates++;
      sample.scored = +match[1];
      sample.size = +match[2];
      mark('quotesMs');
      if (sample.scored) mark('firstScoresMs');
      if (!line.includes('待评分') && !line.includes('刷新失败')) mark('completeMs');
    };
    new MutationObserver(read).observe(target, {childList:true,subtree:true,characterData:true});
    read();
  }, {once:true});
})();
"""

MEASURE = r"""
() => {
  const panel = document.querySelector('#watchTable');
  const list = panel.querySelector('.table-scroll');
  const extra = el => Math.max(0, el.scrollWidth-el.clientWidth);
  return {
    ...window.__watchSample,
    rows: panel.querySelectorAll('tr[data-stock-secid]').length,
    visible: panel.getBoundingClientRect().height>0 && getComputedStyle(panel).visibility!=='hidden',
    viewportOverflowPx:extra(document.documentElement),tableOverflowPx:extra(list),
    priceCalls:performance.getEntriesByType('resource').filter(r=>r.name.includes('phase=quotes')).length,
    scoreCalls:performance.getEntriesByType('resource').filter(r=>r.name.includes('phase=scores')).length,
  };
}
"""


def measure(browser, config, mobile):
    base = config['base']
    width, height = (390, 844) if mobile else (1440, 960)
    context = browser.new_context(viewport={'width': width, 'height': height}, is_mobile=mobile,
                                  has_touch=mobile, locale='zh-CN', timezone_id='Asia/Shanghai',
                                  service_workers='block')
    try:
        name, value = config['cookie'].split('=', 1)
        context.add_cookies([{'url': base, 'name': name, 'value': value, 'httpOnly': True}])
        errors = []
        page = context.new_page()
        page.on('pageerror', lambda error: errors.append(type(error).__name__))
        page.add_init_script(script=OBSERVER)
        page.goto(base + '/#stockwatch', wait_until='domcontentloaded', timeout=30000)
        page.wait_for_function('window.__watchSample?.completeMs > 0', timeout=90000)
        result = page.evaluate(MEASURE)
        result.update(width=width, height=height, mobile=mobile, pageErrors=len(errors))
        if not result['visible'] or result['rows'] != config['size'] or result['size'] != config['size']:
            raise RuntimeError('unexpected visible rows')
        return result
    finally:
        context.close()


def main():
    config = json.load(sys.stdin)
    if not re.fullmatch(r'http://127\.0\.0\.1:\d+', config['base']) or config['size'] not in (20, 60, 200):
        raise ValueError('loopback only')
    with sync_playwright() as playwright:
        binary = os.environ.get('GP_CHROMIUM_PATH') or playwright.chromium.executable_path
        browser = playwright.chromium.launch(headless=True, executable_path=binary)
        try:
            first = config['mobileFirst']
            rounds = [measure(browser, config, mobile) for mobile in (first, not first)]
            print(json.dumps({'browser': browser.version, 'rounds': rounds}))
        finally:
            browser.close()


if __name__ == '__main__':
    main()
