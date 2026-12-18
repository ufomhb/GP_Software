"""用临时测试账号与可控行情，在真实浏览器引擎中复现切换、乱序和缺报。"""
from datetime import date, timedelta
import json
import os
import sys
from urllib.parse import urlsplit, parse_qsl
from playwright.sync_api import sync_playwright, expect


DAYS = [(date(2026, 12, 15) - timedelta(days=i)).isoformat() for i in range(380, -1, -1)
        if (date(2026, 12, 15) - timedelta(days=i)).weekday() < 5][-251:]
INDEX = ['1.000001', '0.399001', '0.399006', '1.000300', '1.000688']
SCREENS = [(1440, 900), (390, 844), (320, 700), (1024, 768)]


def quote(secid, i=0):
    return dict(secid=secid, code=secid.split('.')[-1], name='样本' + secid.split('.')[-1],
                price=101+i, pct=i-4, prevClose=100, quoteDate=DAYS[-1], priceMode='live')


def kline(secid, period):
    dates = [DAYS[-1]+' 09:3'+str(i) for i in range(8)] if period == 1 else DAYS[-160:]
    values = [100+i/10 for i in range(len(dates))]
    points = [dict(d=d, c=v, h=v+1, l=v-1, o=v-.5, v=100, pct=1) for d, v in zip(dates, values)]
    indicators = {k: values for k in 'ma5 ma10 ma20 ma60 kdjK kdjD kdjJ macd dif dea'.split()}
    return dict(secid=secid, candles=points, series=indicators, preClose=None,
                fqtApplicable=secid not in INDEX, fqtApplied=True)


class Feed:
    def __init__(self, watch):
        self.watch = {s['secid']: quote(s['secid'], i) for i, s in enumerate(watch)}
        self.slow = {}
        self.failed = set()
        self.hold_stock = None
        self.fail_stock = None

    def release(self, label):
        route, payload = self.slow.pop(label)
        route.fulfill(json=payload)

    def handle(self, route):
        url = urlsplit(route.request.url)
        endpoint, args = url.path, dict(parse_qsl(url.query))
        key = args.get('secid', '')
        if endpoint == '/api/overview':
            sessions = {k: dict(state='closed', label='已收盘', local='16:00') for k in ['cn','hk','us','eu','futures']}
            route.fulfill(json={'cn': [quote(k) for k in INDEX], 'global': [quote('100.HSI'), quote('100.NDX')],
                                'commodities': [quote('102.CL00Y'), quote('101.GC00Y')], 'fx': [quote('133.USDCNH')],
                                'sessions': sessions, 'breadth': dict(up=5,flat=1,down=6)})
        elif endpoint == '/api/watchlist':
            route.fulfill(json=dict(items=[dict(quote=self.watch[k], advice=None) for k in args['secids'].split(',') if k in self.watch]))
        elif endpoint == '/api/funds/watch':
            route.fulfill(json=dict(items=[dict(code='001156', name='基金样本', type='open', price=1.1234, navPctToday=0.1)]))
        elif endpoint == '/api/funds/stock-detail':
            assert args['code'] == '001156'
            route.fulfill(json=dict(code='001156', basic=dict(name='长名称回归样本成长灵活配置混合型证券投资基金A', ftype='混合型'),
                info=dict(date=DAYS[-1], nav=1.1234, dayPct=0.1),
                positions=[dict(code='600001', name='长名称股票样本', industry='电子设备制造业', pct=-10.83, weight=9.75, changeType='减持', change=-1.14),
                           dict(code='600002', name='缺报价', pct=None, weight=7.2),
                           dict(code='600003', name='缺权重', pct=2.7, weight=None),
                           dict(code='600004', name='零值', pct=0, weight=0)],
                history=[dict(d=d, c=1.0234 + i / 1000) for i, d in enumerate(DAYS[-101:])]))
        elif endpoint == '/api/stock':
            data = dict(quote=self.watch.get(key, quote(key)), kline=kline(key, 101), advice=None)
            if self.fail_stock == key:
                self.fail_stock = None
                route.fulfill(status=503, json={'error':'暂缺'})
            elif self.hold_stock == key:
                self.hold_stock = None
                self.slow['stock'] = (route, data)
            else:
                route.fulfill(json=data)
        elif endpoint == '/api/kline':
            period = int(args['klt'])
            data = kline(key, period)
            if period == 102:
                self.slow['week'] = (route, data)
            elif period == 60 and '60' not in self.failed:
                self.failed.add('60')
                route.fulfill(status=503, json={'error': '暂缺'})
            else:
                route.fulfill(json=data)
        elif endpoint == '/api/intraday':
            route.fulfill(json=dict(candles=kline(key,1)['candles'], period=1, last=100, preClose=None, pct=None))
        elif endpoint == '/api/us':
            route.fulfill(json=dict(indices=[quote('100.NDX'), quote('100.SPX')], hot=[]))
        elif endpoint == '/api/index-compare':
            n = int(args['days'])
            route.fulfill(json=dict(items=[dict(**quote(k), data=[[d, i+100] for i, d in enumerate(DAYS)][-n:]) for k in INDEX]))
        elif endpoint in ('/api/sectors', '/api/sectors/period'):
            period = args.get('period', 'today')
            data = dict(type=args['type'], period=period, total=35, items=[
                dict(name=period+'样本'+str(i), code='BK'+str(i), amountYi=100-i, main=i-12, pct=i/10)
                for i in range(35)])
            if period == '5d':
                self.slow['5d'] = (route, data)
            elif period == '3d' and '3d' not in self.failed:
                self.failed.add('3d')
                route.fulfill(json=dict(items=[], error='未获取到历史数据'))
            else:
                route.fulfill(json=data)
        elif endpoint == '/api/search':
            data = dict(items=[quote('1.600002' if args['q'] == '后' else '1.600001')])
            if args['q'] == '先':
                self.slow['search'] = (route, data)
            else:
                route.fulfill(json=data)
        else:
            route.continue_()


def check_width(page):
    errors = page.evaluate("""() => {
      const d=document.documentElement;
      const areas = [d,...document.querySelectorAll('.modal-stock,.fund-intel,.fund-intel-main,.fund-intel .holding-table,.fund-intel .holding-table th,.fund-intel .holding-table td,.plot-dialog,.quote-workbench .seg,.quote-workbench .plot-controls,.quote-workbench .plot-options,.quote-workbench .plot-range')];
      return areas.filter(el=>el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el=>[el.id||el.className,el.parentElement?.className,el.clientWidth,el.scrollWidth]);
    }""")
    assert not errors, errors


def scenario(browser, info, width, height):
    base = info['base']
    name, value = info['cookie'].split('=', 1)
    phone = width < 781
    ctx = browser.new_context(viewport=dict(width=width,height=height), has_touch=phone, is_mobile=phone,
                              locale='zh-CN', timezone_id='Asia/Shanghai', service_workers='block', reduced_motion='reduce')
    ctx.add_cookies([dict(url=base, name=name, value=value, httpOnly=True)])
    p = ctx.new_page()
    p.set_default_timeout(10000)
    feed, errors = Feed(info['watchlist']), []
    p.on('pageerror', lambda e: errors.append(str(e)[:180]))
    p.route(base+'/api/**', feed.handle)
    find = p.locator

    def hit(selector):
        el = find(selector).first
        if phone:
            el.tap()
        else:
            el.click()

    def swipe(selector, dx, dy=0, fingers=1, hold=False):
        # 合成触控事件，只验证应用的手势分流，不能代替真机手势验收。
        target = find(selector).first
        start = target.evaluate("""(el,n) => {
            const r=el.getBoundingClientRect();
            const x=Math.max(35,Math.min(innerWidth-35,r.left+r.width/2)), y=r.top+r.height/2;
            const touches=Array.from({length:n},(_,i)=>({clientX:x+i*5,clientY:y}));
            el.dispatchEvent(Object.assign(new Event('touchstart',{bubbles:true}),{touches}));
            return [x,y];
        }""",fingers)
        if hold:
            p.wait_for_timeout(760)
        target.evaluate("""(el,[x,y]) => {
            const point={clientX:x,clientY:y};
            el.dispatchEvent(Object.assign(new Event('touchend',{bubbles:true}),{touches:[],changedTouches:[point]}));
        }""",[start[0]+dx,start[1]+dy])

    def view(key):
        find('.nav-tab[data-view="'+key+'"]').evaluate('b=>b.click()')
        expect(find('#view-'+key)).to_be_visible()

    def chart(selector):
        find(selector+' canvas').first.wait_for()
        # 滚动条出现与图表初始化可能相隔一帧，等待尺寸监听完成，再核对宽高。
        p.wait_for_function("""selector => {
            const el = document.querySelector(selector);
            const chart = el && echarts.getInstanceByDom(el);
            return chart && el.clientWidth && el.clientHeight &&
                Math.abs(el.clientWidth - chart.getWidth()) < 2 &&
                Math.abs(el.clientHeight - chart.getHeight()) < 2;
        }""",arg=selector,timeout=2500)

    try:
        p.goto(base+'/#stockwatch', wait_until='domcontentloaded')
        rows = find('#watchTable tbody tr[data-stock-secid]')
        expect(rows).to_have_count(12)
        if width in (320,1024):
            p.evaluate("document.documentElement.dataset.theme='light'")
        if phone:
            hit('[data-mtab="more"]')
            hit('[data-shell-font="xl"]')
            expect(find('html')).to_have_attribute('data-font', 'xl')
            hit('.shell-sheet-modal .modal-close')
            hit('#mobileFind')
        else:
            p.keyboard.press('/')
        expect(find('#searchInput')).to_be_focused()
        expect(find('#searchPop .search-item')).to_have_count(8)
        with p.expect_request('**/api/search?*'):
            find('#searchInput').fill('先')
        find('#searchInput').fill('后')
        expect(find('#searchPop')).to_contain_text('600002')
        feed.release('search')
        p.wait_for_timeout(120)
        expect(find('#searchPop')).not_to_contain_text('600001')
        p.keyboard.press('Escape')
        expect(find('#searchPop')).to_be_hidden()
        hit('#watchGroupBtn' if phone else '#desktopWatchGroups')
        find('#groupName').fill('样本分组')
        find('.phone-members input').nth(1).check()
        find('.phone-members input').nth(4).check()
        hit('#groupSave')
        expect(rows).to_have_count(2)
        find('#watchScope').select_option('rising')
        expect(rows).to_have_count(7)
        hit('[data-watch-rank="pct"]')
        order = rows.evaluate_all('rs=>rs.map(r=>r.dataset.stockSecid)')
        assert order == list(feed.watch)[-1:4:-1], order
        expect(find('#watchTable [data-drag-secid]')).to_have_count(0)
        if width == 1024:
            # 分屏切换不依赖自动刷新，宽屏立即显示当前列表的首只股票与预览。
            expect(find('#watchInspector')).to_be_hidden()
            # 部分引擎的滚动条占据布局宽度。临界值的点击行为必须与可见侧栏一致。
            p.set_viewport_size(dict(width=1280,height=800))
            if p.evaluate("matchMedia('(min-width:1280px)').matches"):
                expect(find('#watchInspector .watch-preview svg')).to_be_visible()
                hit('#watchTable tbody tr:nth-child(2) td:first-child')
                expect(find('#watchInspector')).to_have_attribute('data-secid',order[1])
                expect(find('.modal-stock')).to_have_count(0)
                hit('#watchTable tbody tr:first-child td:first-child')
            else:
                expect(find('#watchInspector')).to_be_hidden()
                hit('#watchTable tbody tr:first-child td:first-child')
                chart('#stockKline')
                p.keyboard.press('Escape')
                expect(find('.modal-stock')).to_have_count(0)
            p.set_viewport_size(dict(width=1320,height=800))
            expect(find('#watchInspector')).to_have_attribute('data-secid',order[0])
            expect(find('#watchInspector .watch-preview svg')).to_be_visible()
            assert '预览' in rows.first.get_attribute('title')
            p.set_viewport_size(dict(width=width,height=height))
            expect(rows.first).to_have_attribute('title','点击查看详情')
            expect(find('#watchInspector')).to_be_hidden()
            assert rows.evaluate_all('rs=>rs.map(r=>r.dataset.stockSecid)') == order
        hit('#watchTable tbody tr:first-child td:first-child')
        i = 0
        if width >= 1280:
            p.keyboard.press('ArrowDown')
            i += 1
            expect(find('#watchInspector')).to_have_attribute('data-secid',order[i])
            p.keyboard.press('Enter')
        chart('#stockKline')
        expect(find('.modal-title')).to_contain_text(order[i])
        check_width(p)
        find('#modalAlertValue').fill('123.45')
        p.keyboard.press('ArrowUp')
        expect(find('.modal-title')).to_contain_text(order[i])
        find('#modalAlertValue').fill('123.45')
        hit('#stockWorkbench [data-bars="30"]')
        hit('#stockWorkbench [data-ind="kdj"]')
        expect(find('#stockWorkbench [data-bars="30"]')).to_have_attribute('aria-pressed','true')
        if phone and width == 390:
            # 模拟屏幕两边均预留 47px，覆盖 980px 桌面分栏与手机横屏的交界。
            edge = p.add_style_tag(content="""@media (orientation:landscape) {
               .overlay .modal.modal-stock {padding-inline:47px !important;}
            }""")
            for w,h in [(568,320),(740,360),(844,390),(1000,520)]:
                p.set_viewport_size(dict(width=w,height=h))
                p.wait_for_timeout(320)
                chart('#stockKline')
                check_width(p)
                assert find('#stockShelf').is_visible() == (w >= 844), w
                assert find('#stockWorkbench').evaluate("""bench=>{
                  const top=bench.querySelector('#stockKline').getBoundingClientRect().top;
                  const price=document.querySelector('.modal-stock .modal-price-row');
                  return price.scrollWidth<=price.clientWidth+1 &&
                    [...bench.querySelector('.plot-controls').children].every(b=>!b.clientWidth||b.getBoundingClientRect().bottom<=top+1);
                }"""), ('stock-controls', w)
            hit('#stockWorkbench [data-expand-chart]')
            expect(find('.plot-dialog')).to_be_visible()
            edge.evaluate('el=>el.remove()')
        else:
            hit('#stockWorkbench [data-expand-chart]')
        expect(find('.plot-dialog')).to_be_visible()
        if phone:
            p.set_viewport_size(dict(width=height,height=width))
            p.wait_for_timeout(400)
        chart('#stockKline')
        check_width(p)
        if phone:
            # 放大后展开列表，严格沿用当前筛选与排序，不从原始自选首行重新开始。
            expect(find('#stockWindow')).to_have_value('30')
            expect(find('#stockStudy')).to_have_value('kdj')
            find('#stockWindow').select_option('60')
            find('#stockStudy').select_option('macd')
            hit('[data-stock-list]')
            expect(find('#stockShelf')).to_be_visible()
            assert find('[data-shelf-id]').evaluate_all('rows=>rows.map(r=>r.dataset.shelfId)') == order
            chart('#stockKline')
            check_width(p)
            # 请求失败时继续显示原股，并能点同一行重试。
            feed.fail_stock = order[1]
            hit('[data-shelf-id="'+order[1]+'"]')
            expect(find('.stock-switch-status')).to_contain_text('暂不可用')
            expect(find('.modal-title')).to_contain_text(order[0])
            expect(find('#modalAlertValue')).to_have_value('123.45')
            chart('#stockKline')
            if height < 740:
                hit('[data-stock-list]')
            # 延迟第二只，选择第三只后再放行第二只。旧响应不可覆盖新的标题、图表和预警。
            feed.hold_stock = order[1]
            with p.expect_request('**/api/stock?*secid='+order[1]+'&*'):
                hit('[data-shelf-id="'+order[1]+'"]')
            if height < 740:
                expect(find('#stockShelf')).to_be_hidden()
                hit('[data-stock-list]')
            hit('[data-shelf-id="'+order[2]+'"]')
            expect(find('.modal-title')).to_contain_text(order[2])
            expect(find('.plot-dialog header b')).to_contain_text(order[2].split('.')[-1])
            feed.release('stock')
            p.wait_for_timeout(150)
            expect(find('.modal-title')).to_contain_text(order[2])
            expect(find('#modalAlertValue')).not_to_have_value('123.45')
            expect(find('#stockWindow')).to_have_value('60')
            expect(find('#stockStudy')).to_have_value('macd')
            chart('#stockKline')
            if height >= 740:
                expect(find('#stockShelf [aria-current]')).to_have_attribute('data-shelf-id',order[2])
                hit('[data-stock-list]')
                chart('#stockKline')
            # 报价区短滑切股，竖滑、长按、多指和图表内拖动都不能改变当前标的。
            for dx,dy,n,hold in [(-25,2,1,False),(-90,88,1,False),(-90,0,2,False),(-90,0,1,True)]:
                swipe('.plot-dialog .expanded-price',dx,dy,n,hold)
            swipe('#stockKline',-92)
            p.wait_for_timeout(100)
            expect(find('.modal-title')).to_contain_text(order[2])
            swipe('.plot-dialog .expanded-price',90)
            expect(find('.modal-title')).to_contain_text(order[1])
            chart('#stockKline')
            hit('.plot-dialog [data-step="-1"]')
            expect(find('.modal-title')).to_contain_text(order[0])
            chart('#stockKline')
            expect(find('#modalAlertValue')).to_have_value('123.45')
            expect(find('.plot-dialog')).to_be_visible()
            p.set_viewport_size(dict(width=width,height=height))
            p.wait_for_timeout(350)
            check_width(p)
        hit('#stockWorkbench [data-fqt="2"]')
        expect(find('#stockChartCaption')).to_contain_text('后复权')
        expect(find('.plot-dialog')).to_be_visible()
        p.keyboard.press('Escape')
        expect(find('.plot-dialog')).to_have_count(0)
        expect(find('#modalAlertValue')).to_have_value('123.45')
        with p.expect_request('**/api/kline?*klt=102&*'):
            hit('[data-stock-period="102"]')
        hit('[data-stock-period="103"]')
        expect(find('#stockChartCaption')).to_contain_text('月K')
        chart('#stockKline')
        feed.release('week')
        p.wait_for_timeout(140)
        expect(find('#stockChartCaption')).to_contain_text('月K')
        hit('[data-stock-period="60"]')
        expect(find('#stockKline')).to_contain_text('重试')
        expect(find('#stockKline canvas')).to_have_count(0)
        hit('[data-stock-period="60"]')
        chart('#stockKline')
        hit('[data-stock-period="1"]')
        chart('#stockKline')
        expect(find('#stockWorkbench .plot-options')).to_be_hidden()
        if phone:
            hit('.stock-stepper [data-step="1"]')
        else:
            p.keyboard.press('ArrowDown')
        i += 1
        expect(find('.modal-title')).to_contain_text(order[i])
        chart('#stockKline')
        expect(find('#stockChartCaption')).to_contain_text('分时')
        p.keyboard.press('Escape')
        expect(rows.nth(i)).to_be_focused()
        expect(rows.nth(i)).to_have_attribute('aria-current','true')
        assert p.url.endswith('#stockwatch')
        view('china')
        hit('#cnKltSeg [data-klt="101"]')
        chart('#cnChart')
        hit('#cnWorkbench [data-bars="30"]')
        expect(find('#cnWorkbench [data-bars="30"]')).to_have_attribute('aria-pressed','true')
        check_width(p)
        find('#cnChart').evaluate("e=>echarts.getInstanceByDom(e).dispatchAction({type:'dataZoom',startValue:9,endValue:50})")
        expect(find('#cnDayDetail')).to_contain_text(DAYS[-160:][50][5:])
        hit('#cnDayDetail')
        chart('#intradayChart')
        expect(find('#overlayRoot .modal-chg')).to_have_text('--')
        p.keyboard.press('Escape')
        find('#cnMoreIndex').select_option('1.000905')
        chart('#cnChart')
        expect(find('#cnChartTitle')).to_contain_text('000905')
        hit('#cnIndexSeg button:first-child')
        chart('#cnChart')
        expect(find('#cnMoreIndex')).to_have_value('')
        chart('#relativeIndexChart')
        hit('[data-compare-days="250"]')
        expect(find('#compareCaption')).to_contain_text('250 个交易日')
        hit('[data-series-id="1.000001"]')
        assert find('#relativeIndexChart').evaluate('e=>echarts.getInstanceByDom(e).getOption().series.length') == 4
        hit('[data-compare-mode="separate"]')
        expect(find('#cnIndexCompare .index-mini-card')).to_have_count(5)
        hit('[data-compare-mode="relative"]')
        chart('#relativeIndexChart')
        view('sectors')
        chart('#sectorTreemap')
        expect(find('#heatChoice option')).to_have_count(12 if phone else 30)
        hit('[data-heat-count="30"]')
        find('#heatChoice').select_option(index=3)
        expect(find('#heatOpen')).to_have_attribute('data-sector-code','BK3')
        find('#sectorTreemap canvas').first.click(position=dict(x=15,y=18))
        expect(find('#heatOpen')).not_to_have_attribute('data-sector-code','BK3')
        with p.expect_request('**/api/sectors/period?*period=5d'):
            hit('[data-sector-period="5d"]')
        expect(find('#sectorTable')).not_to_contain_text('today样本')
        expect(find('#sectorTreemap canvas')).to_have_count(0)
        hit('[data-sector-period="3d"]')
        expect(find('#sectorHotList')).to_contain_text('未获取到历史数据')
        feed.release('5d')
        hit('[data-sector-retry]')
        chart('#sectorTreemap')
        expect(find('#sectorTable')).to_contain_text('3d样本')
        expect(find('#sectorTableCount')).to_contain_text('主力净流入降序')
        hit('[data-compare="on"]')
        expect(find('#sectorCompareChart')).to_contain_text('暂无可对比')
        hit('[data-compare="off"]')
        chart('#sectorBar')
        view('global')
        hit('#globalTable tbody tr:nth-child(2) .global-pick')
        chart('#globalChart')
        check_width(p)
        if width <= 1180:
            hit('#globalJump')
            expect(find('#globalTable .is-selected button')).to_be_focused()
        view('dashboard')
        hit('[data-hero-period="20"]')
        chart('#heroChart')
        assert find('#heroChart').evaluate('e=>echarts.getInstanceByDom(e).getOption().series[0].data.length') == 21
        if phone:
            # 应用设置直接更新打开的画布，无需切页。
            hit('[data-mtab="more"]')
            for font, axis in [('l',12),('xl',13)]:
                hit('[data-shell-font="'+font+'"]')
                assert find('#heroChart').evaluate('e=>echarts.getInstanceByDom(e).getOption().yAxis[0].axisLabel.fontSize') == axis
            hit('.shell-sheet-modal .modal-close')
        hit('[data-hero-period="1"]')
        chart('#heroChart')
        expect(find('#heroRange')).to_contain_text('昨收 100.00')
        # 从全景进入全部明细应沿用当前分类，不能带入之前看的近 3 日行业。
        hit('[data-sector-type="concept"]')
        hit('#view-dashboard .sector-panel [data-goto="sectors"]')
        chart('#sectorTreemap')
        expect(find('[data-sector-page="concept"]')).to_have_attribute('aria-pressed','true')
        expect(find('[data-sector-period="today"]')).to_have_attribute('aria-pressed','true')
        expect(find('#sectorTable')).to_contain_text('today样本')
        view('dashboard')
        hit('[data-asset-secid="102.CL00Y"]')
        chart('#comChart')
        expect(find('#comChartSub')).to_contain_text('102.CL00Y')
        expect(find('#comSnapshot')).not_to_contain_text('元/克')
        hit('#comJump')
        hit('[data-com-secid="101.GC00Y"] .global-pick')
        chart('#comChart')
        expect(find('#comSnapshot')).to_contain_text('元/克')
        check_width(p)
        view('us')
        hit('#usIndexCards [data-us-secid="100.SPX"]')
        chart('#usChart')
        expect(find('#usChartSub')).to_contain_text('100.SPX')
        hit('#usWorkbench [data-bars="60"]')
        hit('#usWorkbench [data-ind="none"]')
        expect(find('#usWorkbench [data-bars="60"]')).to_have_attribute('aria-pressed','true')
        check_width(p)
        view('fundwatch')
        fund = '#fundWatchTable [data-fund-code="001156"]'
        if phone:
            hit(fund+' .fund-tools-toggle')
            expect(find(fund+' [data-fund-action="detail"]')).to_be_visible()
            expect(find(fund+' [data-col="mv"]')).to_be_visible()
            expect(find(fund+' [data-col="nav"]')).to_be_visible()
            expect(find(fund+' [data-col="est"]')).to_be_visible()
            expect(find(fund+' [data-col="day"]')).to_be_visible()
            expect(find(fund+' [data-col="profit"]')).to_be_visible()
            assert find(fund).evaluate("e=>e.scrollWidth <= e.clientWidth+1")
            hit(fund+' .fund-tools-toggle')
            expect(find(fund+' [data-fund-action="remove"]')).to_be_hidden()
            hit('#fundSortBtn')
            expect(find(fund+' [data-fund-action="up"]')).to_be_visible()
            expect(find(fund+' [data-fund-action="down"]')).to_be_visible()
            hit('[data-fund-sort-done]')
        hit(fund+' .fund-watch-name')
        chart('#stockFundChart')
        expect(find('.fund-intel .holding-table th')).to_have_text(['股票','今日涨跌','占净值','较上期'])
        for no, (change, weight) in enumerate([('-10.83%','9.75%'),('--','7.20%'),('+2.70%','--'),('+0.00%','0.00%')]):
            cells = find('.fund-intel .holding-table tbody tr').nth(no).locator('td')
            expect(cells.nth(1)).to_have_text(change)
            expect(cells.nth(2)).to_have_text(weight)
        for n in [60, 20, 0]:
            hit('[data-nav-count="'+str(n)+'"]')
            chart('#stockFundChart')
            expect(find('#stockFundRange')).to_contain_text(str(n or 101)+' 个净值日')
            assert find('#stockFundChart').evaluate('e=>echarts.getInstanceByDom(e).getOption().series[0].data.length') == (n or 101)
        check_width(p)
        if phone:
            for w,h in [(height,width),(width,height)]:
                p.set_viewport_size(dict(width=w,height=h))
                p.wait_for_timeout(320)
                chart('#stockFundChart')
                check_width(p)
                left = find('.fund-nav-panel').bounding_box()
                right = find('.fund-intel-positions').bounding_box()
                if w >= 690:
                    assert left['x']+left['width'] <= right['x']+1
                else:
                    assert left['y']+left['height'] <= right['y']+1
        hit('.fund-intel .modal-close')
        expect(find('.fund-intel')).to_have_count(0)
        assert not errors, errors
        print('OK', width, height, 'touch' if phone else 'desktop', flush=True)
    finally:
        ctx.close()


if __name__ == '__main__':
    bootstrap = json.load(sys.stdin)
    with sync_playwright() as pw:
        engine = os.getenv('GP_MOBILE_ENGINE','chromium')
        browser = pw.webkit.launch(headless=True) if engine == 'webkit' else pw.chromium.launch(
            headless=True, executable_path=os.getenv('GP_CHROMIUM_PATH') or pw.chromium.executable_path)
        for w, h in SCREENS:
            scenario(browser, bootstrap, w, h)
        browser.close()
        print(json.dumps(dict(engine=engine, passed=len(SCREENS), hardware=False)))
