#!/usr/bin/env python3
"""
健保給付規定 PDF 自動更新 update_nhi_rules.py（issue #36）
==========================================================
從健保署固定附件網址下載「完整給付規定」，全部檢查通過才替換 nhi_payment_rules.pdf；
任一項不通過即保留前版（位元不變），主資料照常以前版建置。

在 build_data.py 之前、同一個 job 內執行：以 GITHUB_TOKEN 推送的 commit 不會觸發
其他 workflow，拆成獨立 workflow 會變成「PDF 換了、資料沒重建」。

版本與章節解析一律沿用 build_data.py（parse_rules_version／parse_chapters），
前版即 repo 內現用的 PDF，不另存狀態檔。

結束碼：0＝已更新或無異動；1＝檢查失敗（保留前版）。
$GITHUB_OUTPUT：status=updated|unchanged|failed、needs_review=true|false
"""

import hashlib
import os
import re
import subprocess
import sys
import tempfile
import time
from datetime import date, timedelta

import requests

import build_data as bd

# 說明頁（人工查核用）。該頁有 Cloudflare JavaScript 驗證，程式讀取一律 403，不要改抓它
RULES_PAGE_URL = "https://www.nhi.gov.tw/ch/np-2508-1.html"
# 附件網址不受該驗證影響。健保署改版時在同一網址換檔（2026-12-27 查核），但無官方保證；
# 網址失效時伺服器回 302 轉到首頁而非 404，所以下載時禁止跟隨轉址。
RULES_PDF_URL = "https://www.nhi.gov.tw/ch/dl-100717-e456d68a6e9d4085b4ab7a2c7e37296a-1.pdf"
USER_AGENT = "TFDA-DrugSearch/1.0"

MAX_RETRIES = 4            # 等待 15、30、60 秒
RETRY_BASE_SEC = 15
TIMEOUT_SEC = 60           # requests 的連線／單次讀取逾時；整體上限由 workflow step 把關

# 絕對下限只防「下載到別份文件」；真正的缺漏由與前版比較把關。115.9.22～12.23 四版為
# 424～433 頁、632～637 章，相鄰兩版最多少 1 章。
MIN_PAGES = 300
MIN_CHAPTERS = 500
MAX_PAGE_DROP_RATIO = 0.10
# 頁首日期可能略晚於公布日；超過此天數視為誤植——若採用，之後的正常版本會全被判為倒退
MAX_FUTURE_DAYS = 31


class RulesError(Exception):
    """檢查未通過。review=True：重跑也不會好，需要人看；False：暫時性，下次排程再試。"""

    def __init__(self, message, review=True):
        super().__init__(message)
        self.review = review


# ── 下載 ────────────────────────────────────────────────────────
def check_response(resp, data):
    """確認回應是完整的 PDF。截斷、空檔由 bd.check_payload 拋 IncompleteDownload（可重試）。"""
    if resp.status_code != 200:
        raise RulesError(f"HTTP {resp.status_code}，非預期的回應")
    bd.check_payload(data, resp)
    ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
    if ctype != "application/pdf" or not data.startswith(b"%PDF-"):
        raise RulesError(f"收到的不是 PDF（Content-Type={ctype or '-'}，開頭={data[:16]!r}）")
    if b"%%EOF" not in data[-2048:]:
        raise bd.IncompleteDownload(f"PDF 缺少結尾標記，可能被截斷（{len(data):,} bytes）")


def fetch_pdf(url=RULES_PDF_URL):
    for attempt in range(1, MAX_RETRIES + 1):
        try:
            resp = requests.get(url, timeout=TIMEOUT_SEC, stream=True, allow_redirects=False,
                                headers={"User-Agent": USER_AGENT, "Accept": "application/pdf"})
            if 300 <= resp.status_code < 400:
                raise RulesError(f"附件網址已失效（HTTP {resp.status_code} 轉址至 "
                                 f"{resp.headers.get('Location', '-')}），請更新 RULES_PDF_URL")
            resp.raise_for_status()
            data = b"".join(resp.iter_content(chunk_size=1024 * 1024))
            check_response(resp, data)
            return data
        except requests.RequestException as e:
            if not bd.is_retryable(e):
                raise RulesError(f"下載被拒：{e}") from e
            if attempt == MAX_RETRIES:
                raise RulesError(f"下載失敗（已試 {MAX_RETRIES} 次）：{type(e).__name__}: {e}",
                                 review=False) from e
            wait = RETRY_BASE_SEC * 2 ** (attempt - 1)
            print(f"  ⚠  第 {attempt} 次失敗，{wait} 秒後重試：{e}")
            time.sleep(wait)


# ── 解析與比較 ──────────────────────────────────────────────────
def inspect(path):
    """抽出版本日、頁數、章節。pdftotext 每頁結尾輸出一個換頁字元，以此計頁。"""
    try:
        text = bd.extract_pdf_text(path)
    except (OSError, subprocess.SubprocessError) as e:
        raise RulesError(f"pdftotext 無法解析 {os.path.basename(path)}：{type(e).__name__}: {e}") from e
    chapters = bd.parse_chapters(text)
    return {"version": bd.parse_rules_version(text), "pages": text.count("\f"),
            "chapters": chapters, "problems": bd.chapter_text_problems(text, chapters)}


def _squash(s):
    return re.sub(r"\s+", "", s)


def changed_chapters(old, new):
    """兩版都有、但標題或內文不同的章節。忽略空白：重新匯出 PDF 只會改變排版。"""
    return [k for k in new if k in old and
            any(_squash(old[k][f]) != _squash(new[k][f]) for f in ("title", "content"))]


def roc(d):
    return f"{d.year - 1911}.{d.month}.{d.day}" if d else "不明"


def _listing(nums, limit=40):
    nums = sorted(nums, key=bd._chapter_key)
    return "、".join(nums[:limit]) + (f"…等 {len(nums)} 章" if len(nums) > limit else "")


def validate(new, today):
    """只看新檔本身的檢查。"""
    if new["version"] is None:
        raise RulesError("新檔抽不到版本日（頁首格式可能已改變）")
    if new["version"] > today + timedelta(days=MAX_FUTURE_DAYS):
        raise RulesError(f"新檔版本日 {roc(new['version'])} 晚於今日超過 {MAX_FUTURE_DAYS} 天，疑為誤植")
    if new["pages"] < MIN_PAGES or len(new["chapters"]) < MIN_CHAPTERS:
        raise RulesError(f"新檔內容過少：{new['pages']} 頁（下限 {MIN_PAGES}）、"
                         f"{len(new['chapters'])} 章（下限 {MIN_CHAPTERS}）")
    if new["problems"]:
        raise RulesError(f"新檔章節解析異常：{'；'.join(new['problems'])}")


def compare(old, new):
    """與前版比較，回傳 (status, 說明)；不可採用時拋 RulesError。"""
    if old["version"] is None or not old["chapters"]:
        raise RulesError(f"現用的 {bd.LOCAL_PDF_PATH} 無法解析版本或章節，無從比較")
    if new["version"] < old["version"]:
        raise RulesError(f"版本倒退：官方 {roc(new['version'])}，現用 {roc(old['version'])}")

    # 計「消失的章節」而非淨差：同時增減時淨差會互相抵銷
    removed = set(old["chapters"]) - set(new["chapters"])
    added = set(new["chapters"]) - set(old["chapters"])
    if len(removed) > len(old["chapters"]) * bd.MAX_CHAPTER_DROP_RATIO:
        raise RulesError(f"章節明顯缺漏：少了 {len(removed)} 章（{_listing(removed)}）")
    if new["pages"] < old["pages"] * (1 - MAX_PAGE_DROP_RATIO):
        raise RulesError(f"頁數明顯減少：{old['pages']} → {new['pages']}")

    changed = changed_chapters(old["chapters"], new["chapters"])
    parts = [f"{label} {len(nums)} 章（{_listing(nums)}）" for label, nums in
             (("異動", changed), ("新增", added), ("刪除", removed)) if nums]
    if new["version"] == old["version"]:
        if parts:
            raise RulesError(f"同版（{roc(new['version'])}）但條文不同：{'；'.join(parts)}")
        return "unchanged", "官方檔案已重新產製，但版本與站內採用的條文皆相同"
    return "updated", f"{roc(old['version'])} → {roc(new['version'])}；" + ("；".join(parts) or "條文無異動")


# ── 主流程 ──────────────────────────────────────────────────────
def update(path, today):
    """回傳 (status, 說明)。只有 status == "updated" 時 path 會被改寫。"""
    data = fetch_pdf()
    digest = hashlib.sha256(data).hexdigest()
    print(f"  ✓  下載完成：{len(data):,} bytes，sha256={digest}")

    exists = os.path.exists(path)
    if exists:
        with open(path, "rb") as f:
            if hashlib.sha256(f.read()).hexdigest() == digest:
                return "unchanged", "官方檔案與現用檔案完全相同"

    # 暫存檔放同一目錄，os.replace 才是原子操作
    fd, tmp = tempfile.mkstemp(suffix=".part", dir=os.path.dirname(os.path.abspath(path)))
    try:
        with os.fdopen(fd, "wb") as f:
            f.write(data)
        new = inspect(tmp)
        validate(new, today)
        if exists:
            status, message = compare(inspect(path), new)
        else:
            status, message = "updated", f"首次取得 {roc(new['version'])} 版"
        if status == "updated":
            os.chmod(tmp, 0o644)       # mkstemp 預設 0600
            os.replace(tmp, path)
        return status, message
    finally:
        if os.path.exists(tmp):
            os.remove(tmp)


def _append(env_name, text):
    target = os.environ.get(env_name)
    if not target:
        return
    try:
        with open(target, "a", encoding="utf-8") as f:
            f.write(text)
    except OSError as e:
        print(f"  ⚠  寫入 {env_name} 失敗：{e}", file=sys.stderr)


def report(status, message, review=False):
    # 訊息可能含伺服器回傳的文字：壓成一行，避免夾帶 workflow 指令或多寫一筆 output
    message = " ".join(message.split())
    label = {"updated": "✅ 已更新", "unchanged": "📋 無異動",
             "failed": "⚠️ 檢查失敗，保留前版" + ("（需人工覆核）" if review else "（暫時性，下次排程重試）")}[status]
    print(f"  {label}：{message}")
    if status == "failed" and os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::warning::健保給付規定 PDF {label}：{message}")
    _append("GITHUB_OUTPUT", f"status={status}\nneeds_review={'true' if review else 'false'}\n")
    _append("GITHUB_STEP_SUMMARY",
            f"### 健保給付規定 PDF：{label}\n\n{message}\n\n"
            f"[官方附件]({RULES_PDF_URL})｜[官方說明頁]({RULES_PAGE_URL})\n\n")


def main():
    print("📖 檢查健保署完整給付規定 PDF...")
    try:
        status, message = update(bd.LOCAL_PDF_PATH, date.today())
    except RulesError as e:
        report("failed", str(e), review=e.review)
        return 1
    report(status, message)
    return 0


if __name__ == "__main__":
    sys.exit(main())
