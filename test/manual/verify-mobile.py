"""由同目录的 verify-mobile.mjs 启动。使用隔离账户，不允许指定公网测试目标。"""
import json
import os
import re
import sys

from playwright.sync_api import sync_playwright, TimeoutError


SCREENS = [(320, 700), (360, 740), (390, 844), (430, 932), (768, 1024), (844, 390), (1440, 900)]
# 大字回归交替切换横竖屏，确保宽图缩回窄容器，覆盖股票分栏的切换边界。
READING_SCREENS = [(844, 390), (320, 700), (568, 320), (360, 740), (667, 375), (390, 844),
                   (739, 360), (740, 360), (932, 430), (430, 932)]
VIEWS = "dashboard china global us commodities sectors funds strategy data fundwatch stockwatch paper".split()
# 固定一条长名称，防止外部基金接口缺少数据时裁切检查悄悄跳过。
HEALTH = {
    "ok": True, "sampleDays": 60,
    "totals": {"count": 3, "top3Weight": 100, "hhi": 0.39},
    "portfolio": {"mdd": -12.3, "vol": 20, "avgCorr": 0.85, "maxCorr": 0.91,
                  "mddFrom": "2026-06-01", "mddTo": "2026-07-30"},
    "holdings": [{"code": "510300", "name": "沪深三百交易型基金测试样本", "weight": 43.2,
                  "category": "宽基", "vol": 22.5, "contribPct": -10.43}],
}


def visit(page, name):
    page.locator('.nav-tab[data-view="' + name + '"]').evaluate("e=>e.click()")
    page.locator('#view-' + name + '.is-active').first.wait_for()
    page.wait_for_timeout(380)


def check_cards(page, view, width):
    selector = "#intlFutures,#domFutures" if view == "commodities" else "#fundHealthBody"
    blocks = page.locator(selector)
    page.locator(selector.split(",")[0] + " table tbody td").first.wait_for()
    for i in range(blocks.count()):
        block = blocks.nth(i)
        block.evaluate('e=>scrollTo(0,e.getBoundingClientRect().top+scrollY-140)')
        page.wait_for_timeout(220)
        problems = block.evaluate("""root=>{
          const bad=[];
          for(const el of root.querySelectorAll('tr,th,td,.health-kpi,.health-kpis,.health-cols')){
            const r=el.getBoundingClientRect();
            if(!r.width||!r.height)continue;
            for(let a=el.parentElement;a;a=a.parentElement) {
              const style=getComputedStyle(a).overflowX;
              // 独立横向滚动区允许表格宽于可见区域，不能截断在无法滑动的卡片边界。
              if(style==='auto'||style==='scroll')break;
              const p=a.getBoundingClientRect();
              if((style==='hidden'||style==='clip')&&(r.right>p.right+1||r.left<p.left-1)){
                bad.push([el.tagName,el.className,a.className]);break;
              }
            }
          }
          return bad.slice(0,3)
        }""")
        assert not problems, (view, width, problems)
    if view == "fundwatch":
        end = page.locator("#fundHealthBody .table-scroll").first
        end.evaluate("e=>e.scrollLeft=e.scrollWidth")
        page.wait_for_timeout(150)
        assert end.evaluate("e=>e.scrollWidth-e.clientWidth-e.scrollLeft<=1"), width
    if width <= 430:
        assert page.locator("#marketRail").evaluate("""row=>{
          const current=row.querySelector('[aria-current]'), r=row.getBoundingClientRect();
          const b=current?.getBoundingClientRect();
          return !!b && b.left>=r.left-1 && b.right<=r.right+1;
        }"""), ("active-tab", width, view)


def check_reading(page, view, width):
    # 转屏后同时验证画布实际尺寸。只限制父容器溢出不能证明 ECharts 已经重排。
    measure = """() => [...document.querySelectorAll('.view.is-active .chart-host')]
      .filter(el=>el.clientWidth && el.clientHeight && el.querySelector('canvas'))
      .map(el=>{
        const c=window.echarts?.getInstanceByDom(el), style=getComputedStyle(el);
        const w=el.clientWidth-parseFloat(style.paddingLeft)-parseFloat(style.paddingRight);
        const h=el.clientHeight-parseFloat(style.paddingTop)-parseFloat(style.paddingBottom);
        return [el.id||el.className,w,h,c?.getWidth(),c?.getHeight()];
      }).filter(([,w,h,cw,ch])=>!cw || !ch || Math.abs(w-cw)>2 || Math.abs(h-ch)>2)"""
    try:
        page.wait_for_function("() => (" + measure + ")().length===0", timeout=2500)
    except TimeoutError as exc:
        raise AssertionError(("chart-size",view,width,page.evaluate(measure)[:4])) from exc
    problems = page.evaluate("""() => {
      const targets = ['.panel','.plot-controls','.plot-options','.plot-range','.plot-range .seg',
        '.quote-workbench .seg','.hero-heading','#heroPeriods','#cnIndexSeg','.summary-card',
        '.stat','.paper-balance','.paper-pages','.watch-summary','.phone-watch-tools',
        '.index-card','.fund-summary-grid','.metal-mini-card','.metal-intraday-grid'];
      const active = document.querySelector('.view.is-active');
      const visible = e => e && e.clientWidth > 0 && e.clientHeight > 0;
      const bad = [document.querySelector('.topbar'),document.querySelector('.mobile-tabs'),
        ...active.querySelectorAll(targets.join(','))].filter(visible)
        .filter(el => el.scrollWidth > el.clientWidth + 2)
        .map(el => [el.id||el.className, el.clientWidth,el.scrollWidth]);
      for (const el of active.querySelectorAll('#watchTable tbody tr:first-child td, .paper-balance b, .plot-controls button, .plot-range button')) {
        if (visible(el) && el.scrollWidth > el.clientWidth+2) {
          bad.push([el.tagName,el.textContent.trim().slice(0,16),el.clientWidth,el.scrollWidth]);
        }
      }
      return bad.slice(0,6);
    }""")
    assert not problems, ("reading", view, width, problems)


def check_deployment_tabs(page, base):
    """避免把整个页面无溢出误判为横向滚动容器内的选中项完全可见。"""
    page.route(base + "/api/admin/deploy/status*", lambda route: route.fulfill(json={"supported": False}))
    page.route(base + "/api/admin/switch/witness", lambda route: route.fulfill(json={"configured": False}))
    page.goto(base + "/admin.html", wait_until="domcontentloaded")
    page.locator('[data-sec="deploy"]').first.click()
    page.locator('#adminTabs [data-tab="witness"]').click()
    page.locator("#witnessView .wa-heading").wait_for()
    sizes = [(320, 680), (360, 720), (375, 812), (390, 844), (412, 915),
             (768, 1024), (844, 390), (320, 680), (1024, 768), (1440, 900)]
    for w, h in sizes:
        page.set_viewport_size({"width": w, "height": h})
        page.wait_for_timeout(220)
        shown = page.locator("#adminTabs").evaluate("""el=>{
          const r=el.getBoundingClientRect();
          const tabs=[...el.querySelectorAll('button')];
          return tabs.length===4 && tabs.every(tab=>{
            const t=tab.getBoundingClientRect();
            return t.left>=r.left-.1 && t.right<=r.right+.1 && t.width>=42
              && tab.scrollWidth<=tab.clientWidth+1 && (innerWidth>540 || t.height>=44);
          });
        }""")
        assert shown, ("admin-deploy-tabs", w, h)
        if w <= 860:
            opaque = page.locator(".admin-side").evaluate("""el=>{
              const ctx=document.createElement("canvas").getContext("2d");
              ctx.fillStyle=getComputedStyle(el).backgroundColor;
              ctx.fillRect(0,0,1,1);
              return ctx.getImageData(0,0,1,1).data[3]===255;
            }""")
            assert opaque, ("admin-navigation-background", w, h)
    return len(sizes)


def run():
    info = json.load(sys.stdin)
    base = info["base"]
    if not re.fullmatch(r"http://127\.0\.0\.1:[0-9]+", base):
        raise ValueError("仅允许本机测试实例")
    name, value = info["cookie"].split("=", 1)
    errors = []
    with sync_playwright() as pw:
        engine = os.getenv("GP_MOBILE_ENGINE", "chromium")
        if engine not in ("chromium", "webkit"):
            raise ValueError("请选择 chromium 或 webkit")
        browser = pw.webkit.launch(headless=True) if engine == "webkit" else pw.chromium.launch(
            headless=True, executable_path=os.getenv("GP_CHROMIUM_PATH") or pw.chromium.executable_path)
        context = browser.new_context(viewport={"width": 390, "height": 844}, has_touch=True,
                                      is_mobile=True, locale="zh-CN", timezone_id="Asia/Shanghai",
                                      service_workers="block", reduced_motion="reduce")
        context.add_cookies([{"url": base, "name": name, "value": value, "httpOnly": True}])
        page = context.new_page()
        page.on("pageerror", lambda e: errors.append(str(e)[:160]))
        page.set_default_timeout(25000)
        page.route(base + "/api/portfolio/health?*", lambda route: route.fulfill(json=HEALTH))
        page.goto(base + "/#stockwatch", wait_until="domcontentloaded")
        page.locator("#watchTable tbody tr").nth(11).wait_for()
        font = os.getenv("GP_MOBILE_FONT", "")
        if font and font not in ("l", "xl"):
            raise ValueError("大字回归请选择 l 或 xl")
        screens = READING_SCREENS if font else SCREENS
        if font:
            page.locator('[data-mtab="more"]').tap()
            page.locator('[data-shell-font="' + font + '"]').tap()
            page.locator('.shell-sheet-modal .modal-close').tap()
            assert page.locator('html').get_attribute("data-font") == font
        for view in VIEWS:
            visit(page, view)
            for width, height in screens:
                page.set_viewport_size({"width": width, "height": height})
                page.evaluate("""([w,font])=>{
                  const d=document.documentElement.dataset;
                  d.theme=[360,768,740,932].includes(w)?'light':'dark';
                  if (!font) d.font=w===430?'xl':'m';
                }""", [width, font])
                page.wait_for_timeout(230)
                w, scroll, top, bottom = page.evaluate("""()=>{
                  const d=document.documentElement;
                  return [d.clientWidth,d.scrollWidth,document.querySelector('#marketRail').offsetWidth,
                    document.querySelector('#mobileTabs').offsetWidth];
                }""")
                mobile = width <= 780 or height < 520
                assert w <= width+1 and scroll <= w+1, (view, width, w, scroll)
                assert bool(top) == mobile and bool(bottom) == mobile, (view, width, top, bottom)
                if font:
                    check_reading(page, view, width)
                if view in ("commodities", "fundwatch") and width <= 430:
                    check_cards(page, view, width)
            page.set_viewport_size({"width": 390, "height": 844})
        visit(page, "fundwatch")
        page.locator('#marketRail [data-to="#fundPnlPanel"]').tap()
        page.wait_for_timeout(800)
        last = page.evaluate("scrollY")
        assert last > 300, ("fund-scroll", last)
        page.locator('[data-mtab="stockwatch"]').tap()
        page.locator('#marketRail [data-to="fundwatch"]').tap()
        page.wait_for_timeout(350)
        actual = page.evaluate("scrollY")
        assert abs(actual-last) < 100, ("restore", last, actual)
        page.locator("#jumpToTop").tap()
        page.wait_for_function("scrollY===0")
        layouts = check_deployment_tabs(page, base)
        assert not errors, errors[:4]
        print(json.dumps({"engine": engine, "deploymentTabLayouts": layouts, "hardware": False, "font": font or "mixed", "passed": len(screens)*len(VIEWS), "pageErrors": len(errors),
                          "fundScroll": [last, actual], "cardClipping": False, "jumpToTop": True}))
        browser.close()


if __name__ == "__main__":
    run()
