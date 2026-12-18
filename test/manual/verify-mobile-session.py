"""隔离实例内的 iPhone / Android 浏览器模拟，仅在 verify-mobile-session.mjs 中调用。"""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import runpy
import sys

from playwright.sync_api import sync_playwright

# 复用同一首次行情、首次评分与结束绘制判定，避免两种测量口径不同。
metrics = runpy.run_path(str(Path(__file__).resolve().parents[2] / 'scripts' / 'session-browser.py'))
def iso():
    return datetime.now(timezone.utc).isoformat(timespec='milliseconds')


def visit(pw, model, cfg):
    device = dict(pw.devices[model])
    engine = device.pop('default_browser_type')
    assert engine == ('webkit' if model == 'iPhone 13' else 'chromium')
    exe = os.getenv('GP_CHROMIUM_PATH') if engine == 'chromium' else None
    browser = getattr(pw, engine).launch(headless=True, executable_path=exe)
    try:
        ctx = browser.new_context(**device, service_workers='block', reduced_motion='reduce',
                                  locale='zh-CN', timezone_id='Asia/Shanghai')
        name, value = cfg['cookie'].split('=', 1)
        ctx.add_cookies([dict(url=cfg['base'], name=name, value=value, httpOnly=True)])
        p = ctx.new_page()
        p.set_default_timeout(25000)
        errors = []
        p.on('pageerror', lambda e: errors.append(type(e).__name__))
        p.add_init_script(script=metrics['OBSERVER'])
        start = iso()
        p.goto(cfg['base'] + '/#stockwatch', wait_until='domcontentloaded')
        p.wait_for_function('window.__watchSample?.completeMs > 0', timeout=115000)
        row = p.evaluate(metrics['MEASURE'])
        row.update(engine=engine, engineVersion=browser.version, profile=model, startedAt=start,
                   portrait=p.viewport_size, longTasksSupported=bool(row.get('longTasksSupported')))
        if not row['longTasksSupported']:
            for metric in ('longTasks', 'blockingMs', 'longestMs'):
                row[metric] = None
        assert row['rows'] == row['size'] == 200 and row['visible'] and not row['viewportOverflowPx']
        assert row.get('firstScoresMs') and 0 < row['scored'] <= 200
        table = '#watchTable'
        rows = p.locator(table + ' tr[data-stock-secid]')
        box = p.locator('#watchQuery')
        p.locator('#watchFind').tap()
        box.wait_for(state='visible')
        assert p.locator('#watchFind').get_attribute('aria-expanded') == 'true'
        box.fill(cfg['firstCode'])
        p.wait_for_function("document.querySelectorAll('#watchTable tr[data-stock-secid]').length === 1")
        assert rows.first.get_attribute('data-stock-secid').endswith('.' + cfg['firstCode'])
        box.fill('')
        p.wait_for_function("document.querySelectorAll('#watchTable tr[data-stock-secid]').length === 200")
        box.blur()
        p.locator('#watchFind').tap()
        box.wait_for(state='hidden')
        rank = p.locator(table+' [data-watch-rank="pct"]')
        for order in ['descending', 'ascending', None]:
            rank.tap()
            assert rank.evaluate("btn=>btn.parentElement.getAttribute('aria-sort')") == order
        rows.first.locator('[data-watch-action="menu"]').tap()
        menu = p.locator('.phone-security-menu')
        menu.wait_for()
        assert menu.locator('[data-pick]').count() == 6
        menu.locator('[data-pick="chart"]').tap()
        step = p.locator('.stock-stepper')
        step.wait_for()
        assert re.match(r'^1\s*/\s*200$', step.locator('span').inner_text().strip())
        step.locator('[data-step="1"]').tap()
        p.wait_for_function("document.querySelector('.stock-stepper span')?.textContent.trim().startsWith('2 / ')")
        p.locator('.modal:has(.stock-stepper) [data-close]').first.tap()
        step.wait_for(state='detached')
        w, h = row['portrait']['width'], row['portrait']['height']
        p.set_viewport_size({'width': h, 'height': w})
        p.wait_for_timeout(450)
        row['landscape'] = p.viewport_size
        row['landscapeOverflow'] = p.evaluate("Math.max(0,document.documentElement.scrollWidth-innerWidth)")
        p.set_viewport_size(row['portrait'])
        p.wait_for_timeout(420)
        row['returnedRows'] = rows.count()
        row['returnedOverflow'] = p.evaluate("Math.max(0,document.documentElement.scrollWidth-innerWidth)")
        assert not errors and not row['landscapeOverflow'] and not row['returnedOverflow'] and row['returnedRows'] == 200
        row.update(pageErrors=len(errors), searchThenClear=[1,200], pctSort=['desc','asc','reset'],
                   menuItems=6, nextStock=True, finishedAt=iso())
        return row
    finally:
        browser.close()


if __name__ == '__main__':
    args = json.load(sys.stdin)
    assert re.fullmatch(r'http://127\.0\.0\.1:\d+', args['base'])
    devices = ['iPhone 13', 'Pixel 7']
    if args['androidFirst']:
        devices.reverse()
    with sync_playwright() as pw:
        rounds = [visit(pw, device, args) for device in devices]
    for i, item in enumerate(rounds):
        item['serverCache'] = 'warm' if i else 'cold'
    print(json.dumps(dict(version=args['version'], sampleSha256=args['sampleSha256'],
                          isolated=True, hardware=False, rounds=rounds)))
