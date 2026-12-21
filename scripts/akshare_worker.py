"""Optional AKShare reader. One JSON line per request/response, no network listener."""
import datetime as dt
import json
import re
import sys
import threading
from concurrent.futures import ThreadPoolExecutor

# Some upstream routines print progress. Keep the protocol channel private.
output, sys.stdout = sys.stdout, sys.stderr
write_lock = threading.Lock()


def send(**message):
    with write_lock:
        print(json.dumps(message, ensure_ascii=False, allow_nan=False, separators=(",", ":")),
              file=output, flush=True)


def read(ak, feed, symbol, period, adjust, count):
    # Never dispatch an attribute name, URL or arbitrary kwargs from the client.
    stock = re.fullmatch(r"(?:sh(?:60|68)|sz(?:00|30))[0-9]{4}", symbol)
    index = re.fullmatch(r"(?:sh000|sz399)[0-9]{3}", symbol)
    etf = re.fullmatch(r"(?:sh(?:51[0-8]|56[0-9]|58[0-9])|sz15[0-9])[0-9]{3}", symbol)
    if feed == "stock_zh_a_hist_tx" and stock and adjust in ("", "qfq", "hfq"):
        # Bound year-by-year pagination even if a client requests a very long history.
        end = dt.datetime.now(dt.timezone(dt.timedelta(hours=8))).date()
        start = end - dt.timedelta(days=min(3650, count * 2 + 32))
        return ak.stock_zh_a_hist_tx(symbol=symbol, start_date=start.strftime("%Y%m%d"),
                                     end_date=end.strftime("%Y%m%d"), adjust=adjust)
    if feed == "stock_zh_a_hist_sina" and stock and not adjust:
        return ak.stock_zh_a_hist_sina(symbol=symbol, adjust="")
    if feed == "fund_etf_hist_sina" and etf and not adjust:
        return ak.fund_etf_hist_sina(symbol=symbol)
    if feed == "index_zh_daily_sina" and index:
        return ak.index_zh_daily_sina(symbol=symbol)
    if feed == "index_us_daily_sina" and symbol in (".INX", ".IXIC", ".NDX", ".DJI"):
        return ak.index_us_daily_sina(symbol=symbol)
    if feed == "index_hk_daily_sina" and symbol in ("HSI", "HSTECH"):
        return ak.index_hk_daily_sina(symbol=symbol)
    if feed == "stock_zh_a_hist_min_sina" and (stock or index or etf) and period in (1, 5, 15, 30, 60):
        return ak.stock_zh_a_hist_min_sina(symbol=symbol, period=str(period), adjust="")
    if feed == "fund_open_fund_info_em" and re.fullmatch("[0-9]{6}", symbol):
        return ak.fund_open_fund_info_em(symbol=symbol, indicator="单位净值走势")
    if feed == "stock_news_global_cls":
        return ak.stock_news_global_cls()
    if period in (1, 3, 5, 10, 20):
        span = "即时" if period == 1 else f"{period}日排行"
        if feed == "stock_fund_flow_industry_ths":
            return ak.stock_fund_flow_industry_ths(symbol=span)
        if feed == "stock_fund_flow_concept_ths":
            return ak.stock_fund_flow_concept_ths(symbol=span)
    raise ValueError("unsupported")


def handle(ak, job):
    try:
        count = min(10000, max(1, int(job["count"])))
        data = read(ak, job["feed"], job.get("symbol", ""), job.get("period"),
                    job.get("adjust", ""), count)
        if data is None or data.empty:
            send(id=job["id"], error="empty")
            return
        data = data.tail(count).copy()
        # Dates are exchange-local trading dates, never Unix timestamps or UTC conversions.
        for field in ("date", "day", "净值日期", "发布日期", "发布时间"):
            if field in data:
                data[field] = data[field].astype(str)
        rows = json.loads(data.to_json(orient="records", force_ascii=False, double_precision=12))
        send(id=job["id"], rows=rows)
    except Exception as exc:
        # Raw upstream errors may contain URLs, tokens or fragments of HTML.
        send(id=job["id"], error=type(exc).__name__)


def main():
    try:
        import akshare as ak
        from py_mini_racer import mini_racer
        if ak.__version__ != "1.20.88":
            send(error="version")
            return
        ak.set_timeout((3, 5))
        # 新浪指数、基金和同花顺会在首个请求创建 V8 实例。Windows 下让
        # 多个线程同时创建首个实例可能导致原生进程退出，先在主线程完成。
        with mini_racer() as context:
            context.eval("1")
    except Exception:
        send(error="import")
        return
    send(ready=True)
    with ThreadPoolExecutor(max_workers=3) as pool:
        for line in sys.stdin:
            job = json.loads(line)
            if job.get("feed") == "check":
                send(id=job["id"], rows=[{"version": ak.__version__}])
                continue
            pool.submit(handle, ak, job)


if __name__ == "__main__":
    main()
