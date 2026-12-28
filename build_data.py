#!/usr/bin/env python3
"""
藥品資料預處理腳本 build_data.py
=================================
從食藥署、健保署 API 下載資料，並從健保署完整給付規定 PDF 解析章節對照表，
合併輸出為精簡 JSON 供前端使用。

格式（經實測）：
  - FDA 37/39/42：ZIP 檔，內含 JSON
  - NHI CSV：UTF-8 BOM 開頭的 CSV
  - NHI PDF：完整給付規定（pdftotext 提取章節對照，作為連結失效時的備援）

判定邏輯：
  - 健保品項 = NHI 有對應代號（不論有無特殊給付規定）
  - 給付規定章節連結 = 直接使用 NHI「藥品代碼超連結」欄位（最權威）
  - 章節對照備援 = 從 PDF 解析「2.6.1.」對應的完整規定文字（連結失效時）
  - 仿單連結 = 優先用食藥署新版 mcp.fda.gov.tw/im_detail_1/{許可證字號}

依賴：pip install requests
系統工具：pdftotext（poppler-utils；GitHub Actions Ubuntu 預裝）
"""

import csv
import io
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import datetime, date

# 本腳本大量以 emoji 標示進度。Windows 主控台預設 cp950 無法編碼這些字元，
# print() 會拋 UnicodeEncodeError，而該例外一旦落入下方的下載函式，
# 會被誤報成「下載失敗」——編碼問題偽裝成網路問題，極難排查。
# CI（Ubuntu/UTF-8）不受影響，此處是為了讓本機也能直接執行。
for _stream in (sys.stdout, sys.stderr):
    if hasattr(_stream, "reconfigure"):
        _stream.reconfigure(encoding="utf-8", errors="replace")

try:
    import requests
except ImportError:
    print("✗  缺少 requests 套件", file=sys.stderr)
    sys.exit(1)

from us_label import MATCH_RULES_VERSION as US_LABEL_RULES_VERSION, item_us_label

# ─── 設定 ───────────────────────────────────────────────────────
API_37  = "https://data.fda.gov.tw/data/opendata/export/37/json"
API_39  = "https://data.fda.gov.tw/data/opendata/export/39/json"
API_42  = "https://data.fda.gov.tw/data/opendata/export/42/json"
API_NHI = "https://info.nhi.gov.tw/api/iode0000s01/Dataset?rId=A21030000I-E41001-001"

# 食藥署電子仿單新版查詢 URL（直接帶許可證字號，最穩定）
FDA_PACKAGE_INSERT_URL = "https://mcp.fda.gov.tw/im_detail_1/{license}"

OUTPUT_FILE  = "drugs_data.json"
VERSION_FILE = "data_version.json"   # 建置時間戳獨立存放，見 Step 4 說明
TIMEOUT_SEC  = 180

# NHI 有效起迄日「非空但無法解析」的容忍上限；超過即視為來源格式變更並中止
MAX_BAD_DATE_RATIO = 0.01

# 與上一版 data_version.json 比較的相對降幅上限（2026-11-09，PR #22 #6）。
# 既有守門只有「空」與「< 1000」這類絕對下限，上游回 200 但資料被截斷（如 API 37
# 只回一半）時擋不住。確認是真實的大量註銷時，以環境變數 ALLOW_RECORD_DROP=1 放行
# （workflow_dispatch 的 allow_record_drop 輸入），否則上一版永不更新、守門永遠卡住。
MAX_RECORD_DROP_RATIO = 0.10

# 給付規定章節數的降幅上限（issue #36）。比筆數嚴：115.9.22～12.23 四版相鄰最多少 1 章，
# 少十幾章就代表解析出錯。update_nhi_rules.py 換檔前也用同一上限。
MAX_CHAPTER_DROP_RATIO = 0.02

# 單章字數的合理上限（issue #37）。不是截斷：超過代表附表或其他內容被併入該章，視為解析異常。
# 115.9.22～12.23 四版最長者為 9.69（約 3 萬字）；附表未切除時 15.2 達 20 萬字。
MAX_CHAPTER_CHARS = 60_000

RETRY_BASE_SEC = 5   # 下載重試的退避基數（指數成長：5、10、20…）

# 健保署 API 偶發「未回應即斷線」（RemoteDisconnected；2026-08-30、10-11 兩次
# 使週建置中止，同次 TFDA 三個來源皆正常）。原本 3 次重試約 15 秒內用完，
# 撐不過對方短暫中斷。僅對 NHI 拉長：等待 30、60、120、240 秒，合計 7.5 分鐘，
# 仍在 job timeout（40 分）內。
NHI_MAX_RETRIES    = 5
NHI_RETRY_BASE_SEC = 30

# 下載／解析階段預期會遇到的例外。刻意不catch Exception：
# 例如 print() 的 UnicodeEncodeError 若被吞掉，會偽裝成「下載失敗」，
# 使一個編碼問題看起來像四個網路問題（2026-07-20 實際踩過）。
FETCH_ERRORS = (
    requests.RequestException,
    zipfile.BadZipFile,
    json.JSONDecodeError,
    csv.Error,
    OSError,
)

INGREDIENT_NOISE = {
    'BESYLATE','MALEATE','HYDROCHLORIDE','HCL','SULFATE','SULPHATE',
    'SODIUM','CALCIUM','POTASSIUM','MAGNESIUM','PHOSPHATE','CITRATE',
    'TARTRATE','SUCCINATE','FUMARATE','MESYLATE','ACETATE','LACTATE',
    'CHLORIDE','BROMIDE','IODIDE','OXIDE','MONOHYDRATE','DIHYDRATE',
    'TRIHYDRATE','ANHYDROUS','HYDRATE','HYDRATED',
    'TABLET','TABLETS','CAPSULE','CAPSULES','INJECTION','SOLUTION',
    'GRAM','GRAMS','UNIT','UNITS',
}
# ────────────────────────────────────────────────────────────────


class IncompleteDownload(requests.RequestException):
    """HTTP 200 但內容不完整（截斷、空檔、壞 zip）。無 response 屬性 → is_retryable 視為暫時性。"""


def check_payload(data, resp):
    """在重試迴圈內驗證內容完整性。2026-10-12 TFDA API 37 對 GitHub runner 連續回傳
    PK 開頭但無法解壓的檔案（本機同時段正常），原本解壓在 download() 之後才做，
    壞檔既不重試、log 也看不出收到了什麼。"""
    headers = getattr(resp, "headers", None) or {}
    ctype = headers.get("Content-Type", "")
    clen = headers.get("Content-Length")
    diag = (f"收到 {len(data):,} bytes，Content-Length={clen}，"
            f"Content-Type={ctype or '-'}，開頭={data[:16]!r}")
    if not data:
        raise IncompleteDownload(f"空內容；{diag}")
    # 有 Content-Encoding 時 iter_content 已解壓，長度本來就不會等於 Content-Length
    if clen and clen.isdigit() and not headers.get("Content-Encoding") and int(clen) != len(data):
        raise IncompleteDownload(f"長度不符；{diag}")
    if data[:4] == b"PK\x03\x04" or "zip" in ctype.lower():
        try:
            with zipfile.ZipFile(io.BytesIO(data)) as zf:
                bad = zf.testzip()
        except zipfile.BadZipFile as e:
            raise IncompleteDownload(f"zip 無法開啟（{e}）；{diag}") from e
        if bad is not None:
            raise IncompleteDownload(f"zip 內 {bad} CRC 錯誤；{diag}")


def download(url, label, max_retries=3, retry_base_sec=RETRY_BASE_SEC):
    """下載並回傳 bytes。一律驗證 TLS 憑證——本資料供臨床查詢，
    傳輸遭竄改等同污染藥品資料，寧可建置失敗也不得降級。"""
    print(f"  ⬇  下載中：{label}")
    headers = {
        "User-Agent": "Mozilla/5.0 TFDA-DrugSearch/1.0",
        "Accept": "*/*",
    }
    for attempt in range(1, max_retries + 1):
        try:
            start = time.time()
            resp = requests.get(url, timeout=TIMEOUT_SEC,
                                headers=headers, stream=True)
            resp.raise_for_status()
            data = b''.join(resp.iter_content(chunk_size=1024 * 1024))  # 1 MB chunks
            check_payload(data, resp)
            print(f"     ✓  下載完成（{len(data)/1e6:.2f} MB，{time.time()-start:.1f} 秒）")
            return data
        except requests.RequestException as e:
            if not is_retryable(e):
                # 4xx（除 429 外）重試多少次都是同樣結果，只是白耗 CI 時間
                print(f"     ✗  不可重試的錯誤，放棄：{e}", file=sys.stderr)
                raise
            if attempt >= max_retries:
                raise
            wait = retry_base_sec * (2 ** (attempt - 1))   # 指數退避
            print(f"     ⚠  第 {attempt} 次失敗，{wait} 秒後重試：{e}")
            time.sleep(wait)


def is_retryable(exc):
    """判斷 requests 例外是否值得重試：連線/逾時類是暫時性的，
    4xx 屬用戶端錯誤（429 除外，那是限流）。"""
    resp = getattr(exc, "response", None)
    if resp is None:
        return True          # 連線錯誤、逾時等，無回應可判斷 → 視為暫時性
    code = resp.status_code
    if code == 429 or code >= 500:
        return True
    return not (400 <= code < 500)


def smart_decode(raw):
    if raw[:2] == b'\xff\xfe':
        return raw.decode('utf-16', errors='replace').lstrip('\ufeff')
    if raw[:2] == b'\xfe\xff':
        return raw.decode('utf-16', errors='replace').lstrip('\ufeff')
    if raw[:3] == b'\xef\xbb\xbf':
        return raw[3:].decode('utf-8', errors='replace')
    for enc in ('utf-8', 'big5', 'cp950'):
        try:
            return raw.decode(enc).lstrip('\ufeff')
        except (UnicodeDecodeError, LookupError):
            continue
    return raw.decode('utf-8', errors='replace').lstrip('\ufeff')


def fetch_fda_json(url, label):
    try:
        raw = download(url, label)
        if raw[:4] != b'PK\x03\x04':
            return json.loads(smart_decode(raw))
        with zipfile.ZipFile(io.BytesIO(raw)) as zf:
            json_names = [n for n in zf.namelist() if n.lower().endswith('.json')] or zf.namelist()
            inner = zf.open(json_names[0]).read()
        print(f"     ℹ  解壓出：{json_names[0]}（{len(inner)/1e6:.1f} MB）")
        result = json.loads(smart_decode(inner))
        print(f"     ✓  解析成功，筆數：{len(result):,}")
        return result
    except FETCH_ERRORS as e:
        print(f"     ✗  失敗：{type(e).__name__}: {e}", file=sys.stderr)
        return []


def fetch_nhi_csv(url, label):
    try:
        raw = download(url, label, max_retries=NHI_MAX_RETRIES,
                       retry_base_sec=NHI_RETRY_BASE_SEC)
        text = smart_decode(raw)
        records = list(csv.DictReader(io.StringIO(text)))
        print(f"     ✓  CSV 解析成功，筆數：{len(records):,}")
        return records
    except FETCH_ERRORS as e:
        print(f"     ✗  失敗：{type(e).__name__}: {e}", file=sys.stderr)
        return []


# ── 解析健保署完整給付規定 PDF（章節對照備援）───────────────────
# 本地 PDF 路徑（放在 repo 根目錄，由 update_nhi_rules.py 自動更新，也可人工覆蓋）
LOCAL_PDF_PATH = "nhi_payment_rules.pdf"

# 自動更新持續失敗或被擋下時的最後一道提醒（2026-11-11）。健保署約每月改版一次
# （115.5.22 → 6.23 → 7.23 → 8.21 → 9.22 → 10.22），超過此天數即在建置輸出／
# job summary 警示。只警示不中止：舊版全文仍優於沒有全文，且章節連結不受影響。
# app.js 的 NHI_RULES_STALE_DAYS 須同值（有 pytest 擋）。
NHI_RULES_STALE_DAYS = 45

# 每頁頁首「(115.10.22更新)」；parse_chapters 也以同樣樣式把它從章節內文剔除
RULES_VERSION_RE = re.compile(r'\((\d{2,3})\.(\d{1,2})\.(\d{1,2})更新\)')


def parse_rules_version(text):
    """從 pdftotext 輸出抽出給付規定版本日（民國 → date）；找不到或日期不合法回 None。
    頁首每頁重複；若出現多種版本（合併檔或改版夾頁）取出現最多者，並列印警示。"""
    counts = {}
    for m in RULES_VERSION_RE.finditer(text or ""):
        counts[m.groups()] = counts.get(m.groups(), 0) + 1
    if not counts:
        return None
    if len(counts) > 1:
        seen = "、".join(f"{'.'.join(k)}×{v}" for k, v in counts.items())
        print(f"     ⚠  PDF 頁首出現多種版本日：{seen}（取出現最多者）")
    y, m, d = max(counts, key=counts.get)
    try:
        return date(int(y) + 1911, int(m), int(d))
    except ValueError:
        return None


def rules_staleness_warning(version, today, max_days=NHI_RULES_STALE_DAYS):
    """回傳警示文字；版本日在期限內回 None。未取得版本日一律警示——
    那代表 PDF 缺檔、pdftotext 失敗或頁首格式改了，三者都需要人看。"""
    if version is None:
        return (f"無法取得健保給付規定 PDF 版本日（缺檔、解析失敗或頁首格式改變），"
                f"請確認 {LOCAL_PDF_PATH}")
    age = (today - version).days
    if age > max_days:
        roc = f"{version.year - 1911}.{version.month}.{version.day}"
        return (f"健保給付規定 PDF 為 {roc} 版，已 {age} 天未更新（上限 {max_days} 天），"
                f"請查看自動更新步驟的失敗原因，或至健保署下載新版取代 {LOCAL_PDF_PATH}")
    return None


def report_rules_staleness(version, today):
    """列印並寫入 GitHub Actions 警示與 job summary；寫 summary 失敗不影響建置。"""
    warning = rules_staleness_warning(version, today)
    if version is not None:
        print(f"  給付規定 PDF 版本：{version.year - 1911}.{version.month}.{version.day}"
              f"（{(today - version).days} 天前）")
    if not warning:
        return None
    print(f"  ⚠  {warning}")
    if os.environ.get("GITHUB_ACTIONS") == "true":
        print(f"::warning::{warning}")
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        try:
            with open(summary, "a", encoding="utf-8") as f:
                f.write(f"> [!WARNING]\n> {warning}\n\n")
        except OSError as e:
            print(f"     ⚠  寫入 job summary 失敗：{e}", file=sys.stderr)
    return warning


def extract_pdf_text(path):
    """以 pdftotext -layout 抽出全文；失敗拋 OSError 或 SubprocessError。"""
    # 用暫存目錄而非在 repo 根目錄產生 _extracted.txt：
    # 原作法在 pdftotext 失敗或程序中斷時會把中間檔留在工作目錄，
    # 且該檔未列入 .gitignore，有被誤 commit 的風險。
    with tempfile.TemporaryDirectory() as tmpdir:
        txt_path = os.path.join(tmpdir, "extracted.txt")
        result = subprocess.run(
            ["pdftotext", "-enc", "UTF-8", "-layout", path, txt_path],
            capture_output=True, timeout=120
        )
        if result.returncode != 0:
            raise subprocess.SubprocessError(
                f"pdftotext 結束碼 {result.returncode}：{result.stderr.decode('utf-8', 'replace').strip()}")
        with open(txt_path, "r", encoding="utf-8") as f:
            return f.read()


def fetch_nhi_chapters():
    """
    從本地 PDF 解析健保給付規定章節對照，回傳 (chapters, 版本日 date|None)。
    PDF 由 update_nhi_rules.py 於建置前更新。解析失敗回 ({}, None)，
    由 main() 的章節數守門決定是否中止。
    """
    print("\n  📖 解析健保署完整給付規定 PDF...")

    if not os.path.exists(LOCAL_PDF_PATH):
        print(f"     ⚠  找不到本地 PDF（{LOCAL_PDF_PATH}），跳過章節對照")
        print(f"     ℹ  請從健保署下載最新 PDF 並命名為 {LOCAL_PDF_PATH} 放入 repo 根目錄")
        return {}, None

    print(f"     ℹ  讀取本地 PDF：{LOCAL_PDF_PATH}（{os.path.getsize(LOCAL_PDF_PATH)/1e6:.1f} MB）")

    try:
        text = extract_pdf_text(LOCAL_PDF_PATH)
        print(f"     ℹ  提取文字 {len(text):,} 字元")

        chapters = parse_chapters(text)
        print(f"     ✓  解析得 {len(chapters):,} 個章節")
        tables = [n for n, c in chapters.items() if c.get("table")]
        print(f"     ℹ  含多欄表格（前端警示欄位可能錯位）：{len(tables)} 章（{'、'.join(tables)}）")
        problems = chapter_text_problems(text, chapters)
        if problems:
            # 回空由 main() 的章節數守門中止，不發布混入附表的條文
            print(f"     ✗  章節解析異常：{'；'.join(problems)}")
            return {}, None
        # 沒解析出任何章節時，版本日對使用者沒有意義（前端也不會顯示全文）
        return chapters, (parse_rules_version(text) if chapters else None)

    except (OSError, subprocess.SubprocessError) as e:
        # pdftotext 不存在（本機常見）、逾時、或檔案讀寫失敗皆屬預期範圍，
        # 此處不中止；上一版有章節時由 main() 的章節數守門擋下
        print(f"     ⚠  PDF 解析失敗：{type(e).__name__}: {e}")
        return {}, None


# 附表接在最後一章之後，自「附表一」起整份 PDF 後半都是申請表（issue #37）。內文提到附表時
# 前面有「◎」或其他文字，不會在行首。萬一日後內文換行恰以「附表一」開頭而切太早，
# 會少掉大量章節，由章節數檢查擋下。
APPENDIX_START_RE = re.compile(r'^[ \t]*附表一(?!之)', re.MULTILINE)
# 每節最後一章的內文末尾會帶到下一節標題，如「第7節 腸胃藥物 Gastrointestinal drugs」；
# 英文名可能另起一行。限定在內文最末且不含句號，避免誤刪條文。
TRAILING_SECTION_RE = re.compile(r'\n[ \t]*第[ \t]*\d{1,2}[ \t]*節[^\n。；]*(?:\n[ \t]*[A-Za-z][A-Za-z &,\-]*)?\Z')
# 一行內有兩處以上的寬空白＝至少三欄。欄位抽成純文字後會錯位，前端須警示
TABLE_ROW_RE = re.compile(r'\S {3,}\S.*?\S {3,}\S')


def chapter_text_problems(text, chapters):
    """解析結果是否混入附表。回傳問題描述清單；update_nhi_rules.py 換檔前也用同一檢查。"""
    problems = []
    if not APPENDIX_START_RE.search(text):
        problems.append("找不到「附表一」，無法切除附表")
    long = [f"{n}（{len(c['content']):,} 字）" for n, c in chapters.items()
            if len(c["content"]) > MAX_CHAPTER_CHARS]
    if long:
        problems.append(f"單章超過 {MAX_CHAPTER_CHARS:,} 字：{'、'.join(long)}")
    return problems


def parse_chapters(text: str) -> dict:
    appendix = APPENDIX_START_RE.search(text)
    if appendix:
        text = text[:appendix.start()]
    text = re.sub(r'\n\s*\f\s*', '\n', text)
    text = re.sub(r'\n\s*\d{1,4}\s*\n', '\n', text)

    # 第二分支：pdftotext -layout 會保留縮排，子章節常以「   8.2.9.Thalidomide」出現，
    # 只認行首會漏抓（115.9.22 版漏 44 個章節，致 36 個品項查無規定，且父章節內容
    # 溢入子章節）。縮排行要求「編號.」後（可隔空白）接非空白非數字，避免把
    # 「   0.5 mg/kg」這類劑量數字誤判為章節（劑量另有首段 >20 與「數字後須有點」兩道擋）。
    # 2026-10-22：原本要求點後「緊接」文字，漏抓「 2.6.4. PCSK9…」「 8.2.4.1. Etanercept…」
    # 等 9 章，PCSK9 規定被併進 2.6.3、查 2.6.4 只拿到只有標題的 2.6。
    chapter_re = re.compile(
        r'^(?:(\d{1,2}(?:\.\d{1,3}){1,4}\.?)\s*(.+?)'
        r'|[ \t]+(\d{1,2}(?:\.\d{1,3}){1,4})\.[ \t]*(?=[^\s\d.])(.+?))$',
        re.MULTILINE)
    matches = []
    for m in chapter_re.finditer(text):
        num = (m.group(1) or m.group(3)).rstrip('.')
        parts = num.split('.')
        if not all(p.isdigit() for p in parts):
            continue
        if int(parts[0]) > 20:
            continue
        matches.append((m.start(), num, (m.group(2) or m.group(4)).strip()))

    deduped = dedupe_chapter_matches(matches)
    report_duplicate_chapters(matches, deduped)
    matches = deduped

    chapters = {}
    for i, (start, num, title) in enumerate(matches):
        end = matches[i+1][0] if i+1 < len(matches) else len(text)
        content = text[start:end].strip()
        # 章節剛好在頁尾結束時，次頁頁首會落在內文最末（後面沒有換行），同樣要剔除
        content = re.sub(r'\s*\(\d+\.\d+\.\d+更新\)\s*(?:\n|\Z)', '\n', content).strip()
        content = TRAILING_SECTION_RE.sub('', content).strip()
        content = re.sub(r'\n{3,}', '\n\n', content)
        chapters[num] = {
            'title': title[:150],
            'content': content,
        }
        if TABLE_ROW_RE.search(content):
            chapters[num]['table'] = True
    return chapters


def duplicate_chapter_numbers(matches) -> dict:
    """回傳出現超過一次的章節編號 → 次數。"""
    counts = {}
    for _, num, _ in matches:
        counts[num] = counts.get(num, 0) + 1
    return {n: c for n, c in counts.items() if c > 1}


def _chapter_key(num):
    return tuple(int(p) for p in num.split('.'))


def dedupe_chapter_matches(matches, window=3):
    """同一編號出現多次時，依文件順序挑出真正的章節，其餘自 matches 移除。

    2026-11-09 以真實 PDF 實測：重複全來自內文片段（PCSK9 申請表的「3.1／3.2／3.3」、
    引用句「7.2.1. 規範給予…」），沒有目錄。原本「後出現者覆蓋」讓 3.2 維生素（147 品項）
    與 7.2.1 止吐劑（18 品項）顯示錯誤內容。

    判準：真章節落在順序正確的位置。以「排除所有重複編號後」前後各 window 個鄰居比較，
    每個前鄰 < 本編號、每個後鄰 > 本編號各得 1 分，取最高分；同分時保留最後一次（原行為）。
    缺鄰居（文件頭尾）不給分：poppler 抽字時附件的 9.32.2 是全文最後一個編號，
    原本「無後鄰視為通過」加上前鄰剛好是雜訊 3.4，與真章節同分而被選中（2026-11-09 CI）。
    被移除的片段不再作為切點，其文字併回所在章節（例如 PCSK9 申請表留在 2.6.x 內）。
    """
    dups = duplicate_chapter_numbers(matches)
    if not dups:
        return matches
    anchors = [(i, _chapter_key(num)) for i, (_, num, _) in enumerate(matches) if num not in dups]

    def neighbours(i):
        pos = next((p for p, (j, _) in enumerate(anchors) if j > i), len(anchors))
        prev = [k for _, k in anchors[max(0, pos - window):pos]]
        nxt = [k for _, k in anchors[pos:pos + window]]
        return prev, nxt

    keep = {}
    for i, (_, num, _) in enumerate(matches):
        if num not in dups:
            continue
        key = _chapter_key(num)
        prev, nxt = neighbours(i)
        score = sum(p < key for p in prev) + sum(key < n for n in nxt)
        if num not in keep or score >= keep[num][0]:
            keep[num] = (score, i)
    kept = {i for _, i in keep.values()}
    return [m for i, m in enumerate(matches) if m[1] not in dups or i in kept]


def report_duplicate_chapters(matches, kept, limit=30):
    """印出重複編號清單（實際挑選見 dedupe_chapter_matches）。

    章節總數驗證看不出覆蓋，因為覆蓋不改變 key 的數量，所以每次建置都列出來。
    """
    dups = duplicate_chapter_numbers(matches)
    if not dups:
        print("     章節編號重複：0")
        return
    kept_starts = {m[0] for m in kept}
    titles = {}
    for start, num, title in matches:
        if num in dups:
            mark = "✓" if start in kept_starts else "✗"
            titles.setdefault(num, []).append(f"{mark}{title[:30]}")
    print(f"     ⚠  章節編號重複：{len(dups):,} 個（依文件順序挑選，標 ✓ 者採用），前 {limit} 個：")
    for num in sorted(dups, key=lambda n: [int(p) for p in n.split('.')])[:limit]:
        print(f"        {num} ×{dups[num]}：{' ／ '.join(titles[num])}")


def distinct_atc(matches):
    """一張許可證的匹配裡互不相容的 ATC（已排序）。

    空白不計；健保只登載到上層的代碼（D07AC）與其下層（D07AC13）視為同一個，只留較長者。
    """
    codes = {(m.get("atcCode") or "").strip().upper() for m in matches} - {""}
    return sorted(c for c in codes if not any(o != c and o.startswith(c) for o in codes))


def report_multi_atc(items, limit=30):
    """印出匹配到 2 個以上不同 ATC 的許可證（PR#22 #7）；只供觀測，不改資料。

    同一張許可證理應只有一種成分。code-only 者成分未經比對，較可能是撞號錯配；
    verified 者多為健保對同品項不同規格登載了不同 ATC。回傳命中的 (許可證, ATC 清單)。
    """
    hits = []
    for it in items:
        matches = it.get("nhiMatches") or []
        atcs = distinct_atc(matches)
        if len(atcs) >= 2:
            code_only = any(m.get("confidence") != "verified" for m in matches)
            hits.append((not code_only, it.get("licenseNumber", ""), atcs,
                         it.get("enName", ""), code_only))
    hits.sort()
    n_code_only = sum(1 for h in hits if h[4])
    print(f"  同一許可證匹配到多個 ATC：{len(hits):,} 張（含 code-only {n_code_only:,} 張）")
    for _, lic, atcs, en, code_only in hits[:limit]:
        print(f"     {'⚠ code-only' if code_only else '  verified '} {lic} {en[:40]}：{' ／ '.join(atcs)}")
    if len(hits) > limit:
        print(f"     …其餘 {len(hits) - limit:,} 張未列出")
    return [(h[1], h[2]) for h in hits]


def check_record_drop(prev, total, nhi, max_ratio=MAX_RECORD_DROP_RATIO):
    """與上一版 data_version.json 比較，回傳降幅超標的描述清單（空清單＝通過）。

    prev 缺值、非正整數時該項略過（首次建置或舊格式），不阻擋。
    """
    problems = []
    if not isinstance(prev, dict):
        return problems
    for key, label, now in (("totalRecords", "總筆數", total), ("nhiRecords", "健保品項", nhi)):
        before = prev.get(key)
        if isinstance(before, bool) or not isinstance(before, int) or before <= 0:
            continue
        drop = (before - now) / before
        if drop > max_ratio:
            problems.append(f"{label} {before:,} → {now:,}（降 {drop:.1%}，上限 {max_ratio:.0%}）")
    return problems


def check_chapter_drop(before, now, max_ratio=MAX_CHAPTER_DROP_RATIO):
    """章節數降幅超標時回傳描述，否則 None。before 為 None（首次建置、讀不到）不阻擋。"""
    if not before or (before - now) / before <= max_ratio:
        return None
    return f"給付規定章節 {before:,} → {now:,}（降 {(before - now) / before:.1%}，上限 {max_ratio:.0%}）"


def load_previous_chapters_total(path=OUTPUT_FILE):
    """讀上一版 drugs_data.json 的 _meta.chaptersTotal。_meta 固定寫在檔頭，不必載入整份 20MB+。"""
    try:
        with open(path, encoding="utf-8") as f:
            head = f.read(65536)
        start = head.index('"_meta":') + len('"_meta":')
        total = json.JSONDecoder().raw_decode(head[start:].lstrip())[0]["chaptersTotal"]
    except FileNotFoundError:
        return None
    except (OSError, ValueError, KeyError, TypeError) as e:
        print(f"  ⚠  無法讀取上一版 {path} 的章節數（{type(e).__name__}），略過章節數守門")
        return None
    return total if isinstance(total, int) and not isinstance(total, bool) and total > 0 else None


def load_previous_version(path=VERSION_FILE):
    try:
        with open(path, encoding="utf-8") as f:
            data = json.load(f)
    except FileNotFoundError:
        return None
    except (OSError, json.JSONDecodeError) as e:
        print(f"  ⚠  無法讀取上一版 {path}（{type(e).__name__}），略過降幅守門")
        return None
    return data if isinstance(data, dict) else None


def split_chapter_numbers(chapter_str) -> list:
    """健保 CSV 的章節欄 → 不重複章號。app.js 的 splitChapterNumbers() 須同規則
    （tests/fixtures/chapter_status.json 兩邊都跑）。"""
    nums = (raw.strip().rstrip('.').strip() for raw in re.split(r'[,;，；]', chapter_str or ''))
    return list(dict.fromkeys(n for n in nums if n))


def lookup_chapter(chapter_str: str, chapters: dict) -> list:
    """逐一回傳每個來源章號的查找結果，不略過任何一個（issue #41）：
    原章命中 {chapter, …}／父章替代 {chapter, matched, …}／查無條文 {chapter, missing: True}。

    章節庫為空代表 PDF 解析失敗，不是來源缺章，不可標成 missing，故回空清單。
    """
    if not chapters:
        return []
    result = []
    for num in split_chapter_numbers(chapter_str):
        if num in chapters:
            result.append({'chapter': num, **chapters[num]})
            continue
        # 父層退回
        parts = num.split('.')
        for i in range(len(parts), 0, -1):
            parent = '.'.join(parts[:i])
            if parent in chapters:
                result.append({'chapter': num, 'matched': parent, **chapters[parent]})
                break
        else:
            result.append({'chapter': num, 'missing': True})
    return result


def chapter_refs(details):
    """lookup_chapter 的結果只留章號。條文集中存在輸出檔的 chapters，不隨品項重複（issue #37）。"""
    return [{k: d[k] for k in ("chapter", "matched", "missing") if k in d} for d in details]


def referenced_chapters(items, chapters):
    """取出品項實際引用的章節，依章號排序。引用不存在的章節時拋 KeyError——發生在寫檔之前。

    只有明確標 missing（來源列了章號、給付規定全文卻沒有）的不算引用；其餘對不到就是資料異常。
    """
    nums = {r.get("matched") or r["chapter"] for it in items
            for r in it.get("chapterDetails") or [] if not r.get("missing")}
    return {n: chapters[n] for n in sorted(nums, key=_chapter_key)}


def check_chapter_records(items, chapters):
    """每個來源章號都要有一筆查找結果，且狀態須與章節庫相符（issue #41）。
    不符即拋 ValueError：這是程式或資料異常，不可當成「來源缺章」發布。

    每筆只有一種合法內容：有原章 → {chapter}；否則有上層 → matched 須為最近的那一層；
    都沒有才是 missing。逐筆比對整個 dict，matched 與 missing 並存、或多出欄位也會擋下。
    刻意不呼叫 lookup_chapter()：用被檢查的函式算預期值，等於沒有檢查。
    """
    for it in items:
        details = it["chapterDetails"]
        if [d.get("chapter") for d in details] != split_chapter_numbers(it["nhiChapter"]):
            raise ValueError(f"{it['licenseNumber']}：章節查找結果與來源章號 {it['nhiChapter']!r} 不一致")
        for d in details:
            num = d["chapter"]
            expected = {"chapter": num}
            if num not in chapters:
                # num 的上層中最長者即最近一層；補上「.」以免 2.1 被當成 2.15 的上層
                parents = [c for c in chapters if num.startswith(c + ".")]
                expected.update({"matched": max(parents, key=len)} if parents else {"missing": True})
            if d != expected:
                raise ValueError(f"{it['licenseNumber']}：章節查找結果 {d} 與章節庫不符，應為 {expected}")


def report_missing_chapters(items):
    """來源列了章號、但全文與父章都沒有的章節。只供觀測，前端會逐章警示。"""
    affected = {}
    for it in items:
        for d in it["chapterDetails"]:
            if d.get("missing"):
                affected.setdefault(d["chapter"], set()).add(it["licenseNumber"])
    licenses = set().union(*affected.values())
    listing = "、".join(f"{n}（{len(v)}）" for n, v in sorted(affected.items())[:30])
    print(f"  來源章號查無條文：{len(affected):,} 章，影響 {len(licenses):,} 個品項{'：' + listing if listing else ''}")


# ── 許可證匹配核心 ──────────────────────────────────────────────
def fda_lic_to_keys(license_str):
    """許可證字號 → 索引鍵（補零版＋去零版）。

    放射性藥品的號碼帶 R（如 衛部藥輸字第R00091號），是另一個自 1 起編的序列；
    鍵保留 R 前綴，才不會與同類別的一般號碼（藥輸 000091）撞號。
    """
    m = re.search(r'第(R?)(\d+)號', license_str)
    if not m:
        return set()
    r, n = m.groups()
    return {r + k for k in (n, n.lstrip('0')) if k}


def nhi_code_to_keys(code):
    """健保代號 → 許可證號索引鍵（補零版＋去零版）。

    許可證號的位數由代號格式決定，**每個代號只產一組鍵**：
    - 第 2 碼為字母（新制，如 AC04004710、KC010892B5）→ 取 5 碼
    - 首碼為 X（罕藥舊制，如 X000224138）→ 取 5 碼
    - 其餘「1 字母＋數字」舊制（如 A001046100）→ 取 6 碼
    - 第 2 碼為 R（放射性藥品，如 BR00091223 ↔ 衛部藥輸字第R00091號 Xofigo）→
      鍵保留 R 前綴，只配 R 序列的許可證。推論自 2026-11 資料的唯一一例；
      修正前 58 張 R 序列許可證一律抽不出鍵，Xofigo 被顯示為非健保品項。

    原實作對每個代號同時產 5／6／7 碼前綴，跨許可證撞號（2026-10-22 review 實測
    約 43 筆錯配）：A001046100 的 5 碼前綴 00104 → 104，被配給罕藥輸 000104
    （EVRYSDI），卡片頂層顯示 Magnesium Oxide 的章節與 ATC；NC04899238 的
    6 碼前綴 048992 撞上藥製 048992（Kirtolac）。以現行資料量測，改為依格式
    取鍵後失去健保歸屬的 14 個品項全為錯配，無正確匹配流失。
    """
    if not code:
        return set()
    m = re.fullmatch(r'([A-Za-z])([A-Za-z]?)(\d+)[A-Za-z0-9]*', code.strip())
    if not m:
        return set()
    lead, second, digits = m.groups()
    n = 5 if (second or lead.upper() == 'X') else 6
    # 健保碼末兩碼為包裝／規格碼；部分生物製劑會包含英文字母
    # （例如 KC010892B5），因此只用開頭連續數字產生許可證索引鍵。
    if len(digits) < n or len(code.strip()) < 1 + len(second) + n + 2:
        return set()
    sub = digits[:n]
    r = 'R' if second.upper() == 'R' else ''
    return {r + k for k in (sub, sub.lstrip('0')) if k}


#: 健保代號首碼 → 可對應的許可證類別（license_kind() 的輸出）。
#: 推論自 2026-11-03 drugs_data.json 的 verified 匹配（A 藥製 10,700、B 藥輸 1,710、
#: N 內衛藥製 543、K 菌疫輸 359、V 罕藥輸 67、Y 罕菌疫輸 42、J 菌疫製 9、W 罕藥製 9、
#: Z 罕菌疫製 1；X 為罕藥舊制，橫跨罕藥製與罕菌疫輸）；反例全是撞號錯配。
#: 不在表中的首碼一律不據以排除——查不到比偶發誤配更危險。
NHI_LEAD_KINDS = {
    "A": {"藥製"},
    "B": {"藥輸"},
    "N": {"內衛藥製"},
    "J": {"菌疫製"},
    "K": {"菌疫輸"},
    "V": {"罕藥輸"},
    "W": {"罕藥製"},
    "X": {"罕藥製", "罕藥輸", "罕菌疫製", "罕菌疫輸"},
    "Y": {"罕菌疫輸"},
    "Z": {"罕菌疫製"},
}


def license_kind(lic):
    """許可證字號 → 類別（「衛署／衛部」視為同一序列，「內衛」保留）；抽不出回 None。

    衛署→衛部改制後號碼延續（衛部藥製自約 058000 起），故可合併；內衛藥製則自 1 起
    另行編號、與衛署藥製區間重疊，健保代號亦以 N（而非 A）區分，不可合併。
    """
    m = re.search(r'^\s*(.*?)字第', lic or "")
    if not m or not m.group(1):
        return None
    kind = m.group(1)
    return kind if kind.startswith("內衛") else re.sub(r'^(衛署|衛部)', '', kind)


def nhi_code_kind_compatible(code, lic):
    """健保代號首碼與許可證類別是否相容。

    nhi_code_to_keys()／fda_lic_to_keys() 只比對號碼；各類別自 1 起編號，號碼相同的
    不同類別許可證必然撞號（2026-11-05 review：46 筆，含 3 筆 verified——同成分不同
    品項，如外用 AMMELTZ ↔ DICLOREN 腸溶錠）。首碼未知或類別抽不出時回 True（不排除）。
    """
    allowed = NHI_LEAD_KINDS.get((code or "").strip()[:1].upper())
    kind = license_kind(lic)
    if allowed is None or kind is None:
        return True
    return kind in allowed


def drop_unverified_legacy_rare(matches):
    """排除罕藥舊制（X 開頭）代號中成分未經比對者；回傳 (保留的匹配, 排除筆數)。

    X 是唯一橫跨四種罕藥類別的首碼，nhi_code_kind_compatible() 分不開；成分又抽不出
    token 時（ZINC 短於 5 個字母）就只剩號碼相同這一項依據。2026-11-14 資料的 X 匹配
    共 6 筆：4 筆 code-only 全是錯配（鋅劑 ZINCA／WILIZIN ↔ PROGLYCEM、ORFADIN、TOBI、
    LEUSTATIN，其中 2 筆被選為頂層主紀錄），2 筆 verified 全對。

    只在該許可證另有非 X 代號時才排除——品項不會因此失去健保歸屬（查不到比誤配更危險）；
    只有 X 代號的許可證維持原樣。
    """
    def is_x(m):
        return (m.get("code") or "")[:1].upper() == "X"
    if all(is_x(m) for m in matches):
        return matches, 0
    kept = [m for m in matches if not (is_x(m) and m.get("confidence") != "verified")]
    return kept, len(matches) - len(kept)


def is_raw_material(drug):
    licType = (drug.get('許可證種類') or '').strip()
    usage   = (drug.get('用法用量')   or '').strip()
    return '原料' in licType or '製劑原料' in usage


def ingredient_core(s):
    if not s:
        return set()
    return set(re.findall(r'[A-Z]{5,}', s.upper())) - INGREDIENT_NOISE


def match_confidence(fda_ingr, nhi_ingr):
    """成分比對信心度 → 'verified' | 'code-only' | 'none'。

    - verified  ：雙方都抽得出成分 token 且有交集，成分已確認
    - code-only ：至少一方抽不出可比對的成分（欄位空白、中文成分，或
                  成分名短於 ingredient_core() 的 5 字母門檻，如 IRON/ZINC/UREA），
                  僅靠許可證↔健保代號前綴匹配，未經成分驗證
    - none      ：雙方都有成分但無交集，判定為不同藥品

    刻意保留 code-only 為「匹配成立」：TFDA 成分欄位大量為空或為中文，
    若一律排除會使這些品項全數失去健保歸屬——藥師查不到比偶發誤配更危險。
    改以標記讓前端能區隔顯示，並使弱匹配的規模變成可觀測數字。
    """
    f = ingredient_core(fda_ingr)
    n = ingredient_core(nhi_ingr)
    if not f or not n:
        return 'code-only'
    return 'verified' if (f & n) else 'none'


def ingredients_match(fda_ingr, nhi_ingr):
    return match_confidence(fda_ingr, nhi_ingr) != 'none'


def detect_field(rows, *patterns):
    """依 patterns 順序找出對應的欄位名：先精確比對，再模糊包含比對。

    模糊比對命中多個候選時會印出警告——來源新增相似欄位時，
    原本會靜默改抓到別的欄位，屬於難以察覺的資料錯置。
    """
    if not rows:
        return None
    keys = [str(k).strip() for k in rows[0].keys()]
    for p in patterns:
        if p in keys:
            return p
    for p in patterns:
        hits = [k for k in keys if p in k]
        if hits:
            if len(hits) > 1:
                print(f"     ⚠  欄位「{p}」模糊比對命中多個候選 {hits}，"
                      f"採用第一個：{hits[0]}", file=sys.stderr)
            return hits[0]
    return None


def parse_roc_date(s):
    """民國日期 YYMMDD(6碼)/YYYMMDD(7碼) 連寫格式 → date；失敗回 None。
    例：860901→1997-09-01、1040201→2015-02-01、9991231→永久(哨兵)"""
    s = (s or "").strip()
    if not s.isdigit():
        return None
    if len(s) == 7:
        y, m, d = int(s[:3]), int(s[3:5]), int(s[5:7])
    elif len(s) == 6:
        y, m, d = int(s[:2]), int(s[2:4]), int(s[4:6])
    else:
        return None
    try:
        return date(y + 1911, m, d)
    except ValueError:
        return None


def classify_roc_date(s):
    """民國日期字串 → (date|None, status)，status ∈ {'blank','ok','invalid'}。
    必須區分「欄位空白」與「非空但解析失敗」：前者是資料本來就沒填，
    後者代表來源格式可能已變更，不可當成同一件事處理。"""
    s = (s or "").strip()
    if not s:
        return None, 'blank'
    d = parse_roc_date(s)
    if d is None:
        return None, 'invalid'
    return d, 'ok'


def nhi_is_current(valid_from, valid_to, today):
    """判定 NHI 記錄是否為現行有效 → (is_current, has_invalid_date)。

    解析失敗（非空但格式錯誤）一律排除並回報，不得比照空白視為「無期限有效」。
    否則 NHI 一旦變更日期格式，全部歷史記錄都會被判定為現行有效，
    使用者將看到早已失效的支付價與給付規定。
    """
    s, s_status = classify_roc_date(valid_from)
    e, e_status = classify_roc_date(valid_to)

    if 'invalid' in (s_status, e_status):
        return False, True
    if e and e < today:      # 已逾有效迄日
        return False, False
    if s and s > today:      # 尚未生效
        return False, False
    return True, False


def select_primary_match(matches):
    """從已排序的 NHI 匹配清單挑出「主要紀錄」，供卡片頂層摘要顯示。

    確定性規則：
    1. 有成分已確認（verified）者時，只在 verified 中挑——code-only 可能是撞號錯配，
       不可讓它的章節／ATC 頂替真正的主紀錄（2026-10-22：EVRYSDI 頂層曾顯示
       Magnesium Oxide 的章節 7.1 與 ATC A02AA02）
    2. 同一池中優先取有給付規定章節者，再取代號最小者
    原實作依賴 set／dict 迭代順序，同一份輸入在不同次建置會選出不同紀錄，
    導致頂層 nhiChapter／nhiAtcCode 與明細表格對不起來。

    回傳 {} 表示無匹配。
    """
    if not matches:
        return {}
    verified = [m for m in matches if m.get("confidence") == "verified"]
    pool = verified or matches
    with_chapter = [m for m in pool if m.get("chapter")]
    pool = with_chapter or pool
    return min(pool, key=lambda m: m.get("code", ""))


def price_value(s):
    """支付價字串 → float；無法解析回 0.0"""
    try:
        return float((s or "0").strip() or 0)
    except ValueError:
        return 0.0


# 健保署以 "-" 表示「無支付價／不單獨計價」，屬既定慣例而非髒資料。
# 2026-07-20 實測：全部 224,455 列中有 975 列為 "-"，且異常值僅此一種。
# 若不排除，警告會被這類正常標記淹沒而失去偵測價值。
NO_PRICE_MARKERS = {"-", "－", "—", "N/A", "NA", "無"}


def price_is_malformed(s):
    """支付價非空、非已知的「無價格」標記、卻又無法解析成數字 → True。

    因為現行價 <= 0 會使該品項被整筆剔除，「格式真的壞掉」與「來源標示無價格」
    會導向同一個結果卻代表完全不同的意義。只有前者值得警告——後者是正常的。
    """
    raw = (s or "").strip()
    if not raw or raw in NO_PRICE_MARKERS:
        return False
    try:
        float(raw)
        return False
    except ValueError:
        return True


#: NHI 欄位：缺任一即中止（2026-10-22 review M4）。偵測失敗時原本照常建置，後果各自靜默：
#: 缺有效起訖日 → 所有歷史紀錄都判為現行有效（舊支付價復活）；缺章節 → 全部品項顯示
#: 「未列給付規定章節」；缺支付價 → 全部品項比照 0 元剔除。
REQUIRED_NHI_FIELDS = ("藥品代號", "有效起日", "有效迄日", "給付規定章節", "支付價")

#: API 39／42 的必要欄位。缺了 pkg_dict／img_dict 為空，仿單與外觀圖連結整批消失（M2）。
REQUIRED_FDA_FIELDS = ("API 39 許可證字號", "API 39 仿單連結", "API 42 許可證字號", "API 42 圖檔連結")


def missing_names(mapping):
    """{名稱: 偵測結果} → 偵測失敗（None／空值）的名稱清單，順序同 mapping。"""
    return [name for name, value in mapping.items() if not value]


# ── 主流程 ──────────────────────────────────────────────────────
def main():
    print("=" * 60)
    print(f"  藥品資料預處理｜{datetime.now():%Y-%m-%d %H:%M:%S}")
    print("=" * 60)

    print("\n【Step 1】下載原始資料...")
    raw37   = fetch_fda_json(API_37,  "未註銷藥品許可證資料集（API 37）")
    raw39   = fetch_fda_json(API_39,  "藥品仿單資料集（API 39）")
    raw42   = fetch_fda_json(API_42,  "藥品外觀圖檔資料集（API 42）")
    raw_nhi = fetch_nhi_csv (API_NHI, "健保用藥品項查詢（NHI CSV）")
    nhi_chapters, rules_version = fetch_nhi_chapters()

    print(f"\n  筆數 → 37:{len(raw37):,}  39:{len(raw39):,}  42:{len(raw42):,}  NHI:{len(raw_nhi):,}")
    print(f"  健保章節對照：{len(nhi_chapters):,}")
    report_rules_staleness(rules_version, date.today())
    if not raw37:
        sys.exit("\n⚠  API 37 無資料")
    # 39／42 抓取失敗時 fetch_fda_json 回 []：原本照常建置，仿單／外觀圖連結整批消失而
    # workflow 綠燈（M2）。中止＝上一版 drugs_data.json 不被覆寫，與 NHI 失敗同一政策
    empty = missing_names({"API 39（仿單）": raw39, "API 42（外觀圖）": raw42})
    if empty:
        sys.exit(f"\n⚠  {'、'.join(empty)} 無資料，中止以防止仿單／外觀圖連結整批消失")
    if not raw_nhi:
        sys.exit("\n⚠  NHI 健保 CSV 無資料（API 可能失效或格式已變更），中止以防止覆蓋正常資料")

    # ── 欄位映射 ────────────────────────────────────────────────
    print("\n  === 自動欄位映射 ===")
    K37_indication = detect_field(raw37, "適應症")
    K37_ingredient = detect_field(raw37, "主成分", "成分")
    K37_usage      = detect_field(raw37, "用法用量", "用法")
    K37_lictype    = detect_field(raw37, "許可證種類")
    K37_form       = detect_field(raw37, "劑型")

    K39_lic     = detect_field(raw39, "許可證字號")
    K39_package = detect_field(raw39, "仿單圖檔連結", "仿單檔案連結")
    K39_outer   = detect_field(raw39, "外盒圖檔連結")

    K42_lic   = detect_field(raw42, "許可證字號")
    K42_image = detect_field(raw42, "外觀圖檔連結", "圖檔連結")

    KN_drugcode  = detect_field(raw_nhi, "藥品代號", "藥品代碼", "健保藥品代號", "健保代號")
    KN_chapter   = detect_field(raw_nhi, "給付規定章節", "特殊給付規定章節")
    KN_link      = detect_field(raw_nhi, "給付規定章節連結", "章節連結")
    KN_drugurl   = detect_field(raw_nhi, "藥品代碼超連結", "代碼超連結")
    KN_chname    = detect_field(raw_nhi, "藥品中文名稱", "中文品名", "中文名稱")
    KN_enname    = detect_field(raw_nhi, "藥品英文名稱", "英文品名", "英文名稱")
    KN_ingredient= detect_field(raw_nhi, "成分", "主成分", "藥品成分")
    KN_validto   = detect_field(raw_nhi, "有效迄日", "有效日期", "迄日")
    KN_validfrom = detect_field(raw_nhi, "有效起日", "生效日期", "起日")
    KN_atccode   = detect_field(raw_nhi, "ATC代碼", "ATC")
    KN_price     = detect_field(raw_nhi, "支付價", "健保價")
    print(f"  API 37: 適應症={K37_indication} 成分={K37_ingredient} 用法={K37_usage} 類別={K37_lictype} 劑型={K37_form}")
    if not K37_form:
        # 不中止：主資料照常發布，美國仿單區塊會整批落入 ③（劑型不明），由統計可見
        print("  ⚠  找不到 API 37 劑型欄位，美國仿單參考將全數無法比對", file=sys.stderr)
    print(f"  API 39: lic={K39_lic} 仿單={K39_package} 外盒={K39_outer}")
    print(f"  API 42: lic={K42_lic} 圖檔={K42_image}")
    print(f"  NHI: 代號={KN_drugcode} 章節={KN_chapter} 章節連結={KN_link}")
    print(f"       超連結={KN_drugurl} 成分={KN_ingredient} 有效迄日={KN_validto}")
    print(f"       有效起日={KN_validfrom} ATC代碼={KN_atccode} 支付價={KN_price}")

    missing_nhi = missing_names(dict(zip(REQUIRED_NHI_FIELDS, (
        KN_drugcode, KN_validfrom, KN_validto, KN_chapter, KN_price))))
    if missing_nhi:
        all_cols = list(raw_nhi[0].keys()) if raw_nhi else []
        print(f"  ⚠  NHI CSV 所有欄位：{all_cols}", file=sys.stderr)
        sys.exit(f"⚠  找不到 NHI 欄位：{'、'.join(missing_nhi)}，CSV 格式可能已變更，中止以防止覆蓋正常資料")
    # 模糊比對的退路會搶到別人的欄位：缺「藥品代號」時「藥品代碼」命中「藥品代碼超連結」、
    # 缺「給付規定章節」時命中「給付規定章節連結」——欄位都「找到了」，內容卻是 URL
    nhi_cols = [KN_drugcode, KN_chapter, KN_link, KN_drugurl, KN_chname, KN_enname,
                KN_ingredient, KN_validto, KN_validfrom, KN_atccode, KN_price]
    dup = sorted({c for c in nhi_cols if c and nhi_cols.count(c) > 1})
    if dup:
        sys.exit(f"⚠  NHI 欄位對應重疊：{'、'.join(dup)} 被多個用途同時採用，CSV 格式可能已變更，中止")
    # 欄位名在、整欄卻全空：上面的偵測會通過。有效起訖日全空時空白＝「無期限」，所有歷史
    # 紀錄都判為現行有效（舊支付價復活），日期失敗率卻是 0%，MAX_BAD_DATE_RATIO 擋不到
    blank_nhi = [name for name, col in zip(REQUIRED_NHI_FIELDS, (
        KN_drugcode, KN_validfrom, KN_validto, KN_chapter, KN_price))
        if not any((r.get(col) or "").strip() for r in raw_nhi)]
    if blank_nhi:
        sys.exit(f"⚠  NHI 欄位整欄空白：{'、'.join(blank_nhi)}，CSV 格式可能已變更，中止以防止覆蓋正常資料")
    missing_fda = missing_names(dict(zip(REQUIRED_FDA_FIELDS, (
        K39_lic, K39_package, K42_lic, K42_image))))
    if missing_fda:
        sys.exit(f"⚠  找不到欄位：{'、'.join(missing_fda)}，格式可能已變更，中止以防止覆蓋正常資料")

    # ── Step 2：建立索引 ────────────────────────────────────────
    print("\n【Step 2】建立索引字典...")

    pkg_dict = {}
    if K39_lic:
        for row in raw39:
            lic = (row.get(K39_lic) or "").strip()
            if not lic:
                continue
            for key in (K39_package, K39_outer):
                if key:
                    link = (row.get(key) or "").strip()
                    if link:
                        pkg_dict.setdefault(lic, []).append(link)

    img_dict = {}
    if K42_lic and K42_image:
        for row in raw42:
            lic = (row.get(K42_lic) or "").strip()
            img = (row.get(K42_image) or "").strip()
            if lic and img:
                img_dict.setdefault(lic, []).append(img)

    # ── 收斂 NHI 多筆歷史：每個藥品代號只保留「現行有效」那筆 ──
    # NHI CSV 對每次支付價調整都留一筆歷史記錄（各有有效起日/迄日），
    # 須挑出涵蓋今日的現行記錄，並排除現行支付價為 0（已停止單獨計價／被新代碼取代）。
    today_date = date.today()

    by_code = {}
    for row in raw_nhi:
        code = (row.get(KN_drugcode) or "").strip()
        if code:
            by_code.setdefault(code, []).append(row)

    collapsed = []
    drop_expired = drop_zero = 0
    bad_date_rows = bad_price_rows = 0
    for code, recs in by_code.items():
        current = []
        for r in recs:
            ok, bad = nhi_is_current(
                r.get(KN_validfrom) if KN_validfrom else "",
                r.get(KN_validto)   if KN_validto   else "",
                today_date,
            )
            if bad:
                bad_date_rows += 1
            if ok:
                current.append(r)
        if not current:
            drop_expired += 1
            continue
        # 多筆現行記錄取有效起日最新者
        current.sort(key=lambda r: parse_roc_date(r.get(KN_validfrom)) or date.min,
                     reverse=True)
        chosen = current[0]
        if KN_price and price_is_malformed(chosen.get(KN_price)):
            bad_price_rows += 1
        if price_value(chosen.get(KN_price)) <= 0:   # 現行支付價 0 = 已停用／被取代
            drop_zero += 1
            continue
        collapsed.append(chosen)
    print(f"  NHI 收斂：原始 {len(raw_nhi):,} 筆 → 代號 {len(by_code):,} 種 → "
          f"現行有效 {len(collapsed):,}（剔除已過期 {drop_expired:,}、現行價0 {drop_zero:,}）")

    if bad_price_rows:
        print(f"  ⚠  支付價格式無法辨識：{bad_price_rows:,} 筆（非空、非已知的無價格標記"
              f"{sorted(NO_PRICE_MARKERS)}，仍無法解析為數字，已比照 0 元剔除）")

    # 日期解析失敗率門檻：零星髒資料可容忍，大量失敗代表來源格式已變更
    bad_date_ratio = bad_date_rows / len(raw_nhi) if raw_nhi else 0
    print(f"  日期解析失敗：{bad_date_rows:,} 筆（{bad_date_ratio:.2%}）")
    if bad_date_ratio > MAX_BAD_DATE_RATIO:
        sys.exit(
            f"⚠  NHI 日期解析失敗率 {bad_date_ratio:.2%} 超過門檻 {MAX_BAD_DATE_RATIO:.0%}，"
            f"來源日期格式可能已變更，中止以防止把失效品項當成現行有效"
        )

    nhi_index = {}
    nhi_with_chapter = nhi_with_link = 0
    for row in collapsed:
        code = (row.get(KN_drugcode) or "").strip()
        keys = nhi_code_to_keys(code)
        if not keys:
            continue

        chapter = (row.get(KN_chapter)    or "").strip() if KN_chapter    else ""
        link    = (row.get(KN_link)       or "").strip() if KN_link       else ""
        drugurl = (row.get(KN_drugurl)    or "").strip() if KN_drugurl    else ""
        enname  = (row.get(KN_enname)     or "").strip() if KN_enname     else ""
        chname  = (row.get(KN_chname)     or "").strip() if KN_chname     else ""
        ingr    = (row.get(KN_ingredient) or "").strip() if KN_ingredient else ""
        atccode = (row.get(KN_atccode)    or "").strip() if KN_atccode    else ""
        price   = (row.get(KN_price)      or "").strip() if KN_price      else ""

        payload = {
            "nhiChapter":      chapter,
            "nhiChapterLink":  link,        # 給付規定章節連結（PDF）
            "nhiDrugCode":     code,
            "nhiDrugUrl":      drugurl,     # 藥品代碼超連結（健保署該藥詳細頁）
            "nhiEnName":       enname,
            "nhiChName":       chname,
            "nhiIngredient":   ingr,
            "nhiAtcCode":      atccode,
            "nhiPrice":        price,
        }
        if chapter:
            nhi_with_chapter += 1
        if link:
            nhi_with_link += 1
        for k in keys:
            nhi_index.setdefault(k, []).append(payload)

    print(f"  仿單索引：{len(pkg_dict):,}")
    print(f"  圖檔索引：{len(img_dict):,}")
    # 欄位與資料列都在、每列連結卻是空的（如欄位改名成另一個含相同字樣的欄位）
    empty_idx = missing_names({"仿單索引": pkg_dict, "圖檔索引": img_dict})
    if empty_idx:
        sys.exit(f"⚠  {'、'.join(empty_idx)} 為空，來源格式可能已變更，中止以防止覆蓋正常資料")
    print(f"  健保索引鍵值：{len(nhi_index):,}（含章節 {nhi_with_chapter:,} | 含章節連結 {nhi_with_link:,}）")

    if len(nhi_index) < 1000:
        sys.exit(f"⚠  健保索引鍵值僅 {len(nhi_index):,}（預期 >1000），NHI 資料異常，中止以防止覆蓋正常資料")

    # ── Step 3：合併 ────────────────────────────────────────────
    print("\n【Step 3】合併資料...")
    output = []
    # 去重：同一許可證字號只保留第一筆（API 37 有重複資料）。
    # 改存首筆內容以便量測「被丟棄的重複列是否真的與首筆不同」——
    # 在有實據之前，不為假想的資料遺失改寫合併邏輯。
    seen_licenses = {}
    dup_rows = dup_conflicting = 0
    DUP_CHECK_FIELDS = [f for f in ("中文品名", "英文品名",
                                    K37_indication, K37_ingredient, K37_usage) if f]
    raw_count = matched_nhi = with_chapter = with_chapter_link = 0
    conf_verified = conf_code_only = 0   # 成分比對信心度統計（弱匹配規模需可觀測）
    kind_mismatch = 0                    # 號碼相撞但代號首碼與許可證類別不符而排除者
    legacy_rare_dropped = 0              # 罕藥舊制 X 代號、成分未驗證且另有新制代號而排除者
    us_label_stats = {}                  # 美國仿單參考：品項統計（產鍵／各狀態）
    for drug in raw37:
        lic = (drug.get("許可證字號") or "").strip()
        if not lic:
            continue
        if lic in seen_licenses:
            dup_rows += 1
            first = seen_licenses[lic]
            if any((first.get(f) or "").strip() != (drug.get(f) or "").strip()
                   for f in DUP_CHECK_FIELDS):
                dup_conflicting += 1
            continue
        seen_licenses[lic] = drug

        is_raw = is_raw_material(drug)
        if is_raw:
            raw_count += 1

        # 收集所有匹配的 NHI 紀錄（同一許可證可能有多個包裝規格）
        # fda_lic_to_keys() 回傳 set，而 Python 字串 hash 每個 process 重新隨機化，
        # 直接迭代會使同一份輸入在不同次建置產生不同的輸出順序與主要紀錄。
        # 故此處對 key 排序，最後再對 matches 排序，確保建置可重現。
        nhi_matches = []
        if not is_raw:
            fda_ingr = drug.get(K37_ingredient) if K37_ingredient else ""
            seen_codes = set()
            for k in sorted(fda_lic_to_keys(lic)):
                for c in nhi_index.get(k, []):
                    code = c.get("nhiDrugCode", "")
                    if not code or code in seen_codes:
                        continue
                    if not nhi_code_kind_compatible(code, lic):
                        kind_mismatch += 1
                        continue
                    conf = match_confidence(fda_ingr, c.get("nhiIngredient", ""))
                    if conf == 'none':
                        continue
                    seen_codes.add(code)
                    if conf == 'verified':
                        conf_verified += 1
                    else:
                        conf_code_only += 1
                    nhi_matches.append({
                        "code":    code,
                        "confidence": conf,   # verified=成分已確認 / code-only=僅代號匹配
                        "enName":  c.get("nhiEnName", ""),
                        "chName":  c.get("nhiChName", ""),
                        "chapter": c.get("nhiChapter", ""),
                        "chapterLink": c.get("nhiChapterLink", ""),
                        "drugUrl": c.get("nhiDrugUrl", ""),
                        "atcCode": c.get("nhiAtcCode", ""),
                        "price":   c.get("nhiPrice", ""),
                    })
            nhi_matches, dropped = drop_unverified_legacy_rare(nhi_matches)
            legacy_rare_dropped += dropped
            conf_code_only -= dropped
            nhi_matches.sort(key=lambda m: m["code"])

        nhi_primary = select_primary_match(nhi_matches)

        is_nhi = len(nhi_matches) > 0
        if is_nhi:
            matched_nhi += 1
        if nhi_primary.get("chapter"):
            with_chapter += 1
        if nhi_primary.get("chapterLink"):
            with_chapter_link += 1

        chapter_details = lookup_chapter(nhi_primary.get("chapter", ""), nhi_chapters)

        # 食藥署新版電子仿單連結（穩定）— 每張許可證都有
        fda_package_url = FDA_PACKAGE_INSERT_URL.format(license=lic)

        # 美國仿單參考：有鍵者帶 usLabelKey，其餘帶 usLabelStatus（兩者恰有其一）
        us_kind, us_value = item_us_label(
            drug.get(K37_lictype) if K37_lictype else "",
            is_raw,
            drug.get(K37_form) if K37_form else "",
            drug.get(K37_ingredient) if K37_ingredient else "",
        )
        us_label_field = {"usLabelKey" if us_kind == "key" else "usLabelStatus": us_value}
        stat = "key" if us_kind == "key" else us_value
        us_label_stats[stat] = us_label_stats.get(stat, 0) + 1

        output.append({
            "licenseNumber":    lic,
            "licenseType":      (drug.get(K37_lictype)    or "").strip() if K37_lictype    else "",
            "chName":           (drug.get("中文品名")     or "").strip(),
            "enName":           (drug.get("英文品名")     or "").strip(),
            "indication":       (drug.get(K37_indication) or "").strip() if K37_indication else "",
            "ingredients":      (drug.get(K37_ingredient) or "").strip() if K37_ingredient else "",
            "usage":            (drug.get(K37_usage)      or "").strip() if K37_usage      else "",
            "packageLinks":     pkg_dict.get(lic, []),
            "fdaPackageUrl":    fda_package_url,
            "imageLinks":       img_dict.get(lic, []),
            "nhiChapter":       nhi_primary.get("chapter", ""),
            "nhiChapterLink":   nhi_primary.get("chapterLink", ""),
            "nhiAtcCode":       nhi_primary.get("atcCode", ""),
            "nhiPrimaryCode":   nhi_primary.get("code", ""),   # 頂層摘要的來源代號，供 UI 標示出處
            "nhiMatches":       nhi_matches,     # 所有匹配的 NHI 品項（含代號、品名、規格、支付價、ATC）
            "chapterDetails":   chapter_refs(chapter_details),
            "isRawMaterial":    is_raw,
            "isNhi":            is_nhi,
            **us_label_field,
        })

    print(f"  總筆數：{len(output):,}")
    print(f"  原料藥：{raw_count:,}")
    if dup_rows:
        print(f"  重複許可證：{dup_rows:,} 列被丟棄，其中 {dup_conflicting:,} 列"
              f"與保留的首筆在關鍵欄位上不同"
              f"{'（值得檢視合併策略）' if dup_conflicting else '（純重複，丟棄無損失）'}")
    print(f"  健保品項：{matched_nhi:,}（含特殊規定 {with_chapter:,}，含章節連結 {with_chapter_link:,}）")
    conf_total = conf_verified + conf_code_only
    if conf_total:
        print(f"  成分比對：verified {conf_verified:,}（{conf_verified/conf_total:.1%}）| "
              f"code-only {conf_code_only:,}（{conf_code_only/conf_total:.1%}，僅代號匹配未驗證成分）")
    print(f"  健保代號類別不符（號碼相撞、已排除）：{kind_mismatch:,} 筆")
    print(f"  罕藥舊制 X 代號未驗證成分（另有新制代號、已排除）：{legacy_rare_dropped:,} 筆")
    report_multi_atc(output)
    report_missing_chapters(output)
    print(f"  美國仿單參考（品項）：{', '.join(f'{k} {v:,}' for k, v in sorted(us_label_stats.items()))}")

    prev_version = load_previous_version()
    drops = check_record_drop(prev_version, len(output), matched_nhi)
    prev_chapters = load_previous_chapters_total()
    # 章節歸零必為缺檔或解析失敗，不可能是真實刪減，ALLOW_RECORD_DROP 也不放行
    # 不以「有前版可比」為前提：首次建置或讀不到前版時照樣中止，否則整批解析失敗會被
    # 前端逐章顯示成「條文未能取得」，看起來像個別缺章（issue #41）
    if not nhi_chapters:
        before = f"{prev_chapters:,}" if prev_chapters else "前版不明"
        sys.exit(f"⚠  給付規定章節 {before} → 0，{LOCAL_PDF_PATH} 缺檔或解析失敗，"
                 "中止以防止條文全文整批消失")
    chapter_drop = check_chapter_drop(prev_chapters, len(nhi_chapters))
    if chapter_drop:
        drops.append(chapter_drop)
    if drops:
        if os.environ.get("ALLOW_RECORD_DROP") == "1":
            print(f"  ⚠  降幅超標但已以 ALLOW_RECORD_DROP=1 放行：{'；'.join(drops)}")
        else:
            sys.exit(f"⚠  與上一版相比降幅過大：{'；'.join(drops)}。上游資料可能被截斷，"
                     f"中止以防止覆蓋正常資料；確認為真實註銷或刪減後以 ALLOW_RECORD_DROP=1 重跑")

    # ── Step 4：輸出 ────────────────────────────────────────────
    # 建置時間戳刻意「不」寫入 drugs_data.json：它每次必然改變，會使
    # workflow 的「資料無變動則跳過 commit」永遠無法生效，每週固定產生
    # 一個 20MB+ 的 commit。改寫入獨立的 VERSION_FILE，並只在資料真的
    # 變動時才一起 commit——如此「更新日期」也才真正代表資料更新時間。
    print(f"\n【Step 4】寫入 {OUTPUT_FILE}...")
    check_chapter_records(output, nhi_chapters)
    chapters_out = referenced_chapters(output, nhi_chapters)
    with open(OUTPUT_FILE, "w", encoding="utf-8") as f:
        json.dump({
            "_meta": {
                "totalRecords":   len(output),
                "nhiRecords":     matched_nhi,
                "withChapter":    with_chapter,
                "rawMaterials":   raw_count,
                "chaptersTotal":  len(nhi_chapters),
                # 章節全文所依據的 PDF 版本日（ISO；無則 null）。前端據此標示版本與過期警示。
                # 放 _meta 而非 data_version.json：它隨章節內容一起變，不是建置時間戳
                "nhiRulesVersion": rules_version.isoformat() if rules_version else None,
                "matchVerified":  conf_verified,
                "matchCodeOnly":  conf_code_only,
                # build_us_label.py 與前端都以此核對 us_label_data.json 的規則版本
                "usLabelRulesVersion": US_LABEL_RULES_VERSION,
                "usLabelItems":   us_label_stats,
            },
            # 條文全文集中一份，品項的 chapterDetails 只存章號。須與 data 同檔，
            # 否則兩檔各自更新時，品項可能對到不同版本的條文
            "chapters": chapters_out,
            "data": output,
        }, f, ensure_ascii=False, separators=(",", ":"))
    print(f"  ✓  完成（{os.path.getsize(OUTPUT_FILE)/1e6:.2f} MB）")

    # usLabelGeneratedAt 由 build_us_label.py 寫入；該步驟失敗時保留上一版仿單資料，
    # 其建置時間也須沿用，否則前端會把舊仿單資料標成「建置時間未知」
    version = {
        "generatedAt":   datetime.now().isoformat(),
        "totalRecords":  len(output),
        "nhiRecords":    matched_nhi,
    }
    try:
        with open(VERSION_FILE, encoding="utf-8") as f:
            prev = json.load(f).get("usLabelGeneratedAt")
        if prev:
            version["usLabelGeneratedAt"] = prev
    except (OSError, json.JSONDecodeError, AttributeError):
        pass
    with open(VERSION_FILE, "w", encoding="utf-8") as f:
        json.dump(version, f, ensure_ascii=False, indent=2)
    print(f"  ✓  版本資訊寫入 {VERSION_FILE}")

    # ── Step 5：驗證 ────────────────────────────────────────────
    print("\n【Step 5】驗證範例...")
    for kw in ['NORVASC', 'AMLODIPINE', 'ATORVASTATIN', 'METFORMIN']:
        matches = [d for d in output if kw in (d['enName'] or '').upper()]
        nhi_in  = [d for d in matches if d['isNhi']]
        print(f"\n  🔬 {kw}: 共 {len(matches)} | 健保 {len(nhi_in)}")
        for d in matches[:3]:
            tag      = "💚NHI" if d['isNhi'] else ("⚗原料" if d['isRawMaterial'] else " 一般")
            ch_name  = (d['chName'] or '')[:18]
            lic      = d['licenseNumber']
            print(f"     {tag} {lic} | {ch_name:18}")
            nhi_list = d.get('nhiMatches', [])
            if nhi_list:
                for nm in nhi_list[:5]:
                    chap = (nm.get('chapter') or '-')[:12]
                    en   = (nm.get('enName') or nm.get('chName') or '')[:40]
                    code = nm.get('code', '')
                    print(f"       代號:{code:14} | {en} | ch:{chap}")
            else:
                print("       NHI: 無匹配")

    print("\n" + "=" * 60)
    print("  完成！drugs_data.json 已就緒。")
    print("=" * 60)


if __name__ == "__main__":
    main()
