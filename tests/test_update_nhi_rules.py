"""給付規定 PDF 自動更新（update_nhi_rules.py，issue #36）。

核心不變量：只有「已更新」會改寫 PDF，其餘任何結果前版位元不變、也不留暫存檔。
全程離線：requests.get 換成假回應，pdftotext 換成「去掉 PDF 外殼」——Tests workflow
沒有安裝 poppler。版本日與章節解析走 build_data.py 的真實程式。
"""
from datetime import date

import pytest
import requests

import build_data as bd
import update_nhi_rules as un

TODAY = date(2026, 12, 27)
HEAD, TAIL = b"%PDF-1.7\n", b"\n%%EOF\n"


def pdf(version="115.11.23", n=600, pages=430, edits=None, drop=(), extra=(), appendix=True):
    """合成一份「PDF」：每頁頁首帶版本日，共 n 章（1.1～1.60、2.1～…每首碼 60 章）。"""
    edits = edits or {}
    nums = [f"{i // 60 + 1}.{i % 60 + 1}" for i in range(n)]
    lines = [f"{k}. 藥品{k.replace('.', '之')}\n{edits.get(k, '限用於適應症。')}\n"
             for k in [*nums, *extra] if k not in drop]
    header = f"({version}更新)\n" if version else "\n"
    per = max(1, -(-len(lines) // pages))
    body = [header + "".join(lines[i * per:(i + 1) * per]) for i in range(pages)]
    if appendix:
        body[-1] += "附表一 品名表\n3.99. 附表內的編號\n"
    return HEAD + "\f".join([*body, ""]).encode() + TAIL


class FakeResp:
    def __init__(self, data=b"", status=200, ctype="application/pdf", length=None, **headers):
        self.data, self.status_code = data, status
        self.headers = {"Content-Type": ctype, "Content-Length": str(len(data) if length is None else length),
                        **headers}

    def raise_for_status(self):
        if self.status_code >= 400:
            raise requests.HTTPError(f"{self.status_code} Error", response=self)

    def iter_content(self, chunk_size):
        yield self.data


@pytest.fixture
def env(tmp_path, monkeypatch):
    """回傳 run(*responses)；responses 依序回應各次請求，最後一個重複使用。"""
    path = tmp_path / "nhi_payment_rules.pdf"
    path.write_bytes(pdf())
    out, summary = tmp_path / "output.txt", tmp_path / "summary.md"
    monkeypatch.setattr(bd, "LOCAL_PDF_PATH", str(path))
    monkeypatch.setenv("GITHUB_OUTPUT", str(out))
    monkeypatch.setenv("GITHUB_STEP_SUMMARY", str(summary))
    monkeypatch.setenv("GITHUB_ACTIONS", "true")
    monkeypatch.setattr(un.time, "sleep", lambda s: None)

    class FakeDate(date):
        @classmethod
        def today(cls):
            return TODAY
    monkeypatch.setattr(un, "date", FakeDate)

    def extract(p):
        with open(p, "rb") as f:
            return f.read().removeprefix(HEAD).removesuffix(TAIL).decode()
    monkeypatch.setattr(bd, "extract_pdf_text", extract)

    class Env:
        calls = []

        def run(self, *responses):
            self.calls = []

            def get(url, **kw):
                self.calls.append((url, kw))
                r = responses[min(len(self.calls), len(responses)) - 1]
                if isinstance(r, Exception):
                    raise r
                return r
            monkeypatch.setattr(un.requests, "get", get)
            before = path.read_bytes() if path.exists() else None
            code = un.main()
            result = dict(line.split("=", 1) for line in out.read_text(encoding="utf-8").splitlines())
            assert code == (1 if result["status"] == "failed" else 0)
            if result["status"] != "updated":
                assert (path.read_bytes() if path.exists() else None) == before
            assert not list(tmp_path.glob("*.part"))
            return result["status"], result["needs_review"] == "true", summary.read_text(encoding="utf-8")
    e = Env()
    e.path = path
    return e


# ── 正常路徑 ────────────────────────────────────────────────────
def test_new_version_replaces_pdf_and_lists_changes(env):
    new = pdf("115.12.23", edits={"2.3": "限用於新適應症。"}, drop=["10.60"], extra=["11.1"])
    status, _, summary = env.run(FakeResp(new))
    assert status == "updated"
    assert env.path.read_bytes() == new
    assert "已更新" in summary and "115.11.23 → 115.12.23" in summary
    assert "異動 1 章（2.3）" in summary and "新增 1 章（11.1）" in summary and "刪除 1 章（10.60）" in summary


def test_identical_file_is_unchanged(env):
    status, _, summary = env.run(FakeResp(pdf()))
    assert status == "unchanged" and "無異動" in summary


def test_same_version_reexported_is_unchanged(env):
    """同版重新匯出：位元不同、只有排版空白不同 → 不換檔，否則每次重匯出都產生 7MB 提交。"""
    status, review, _ = env.run(FakeResp(pdf(edits={"2.3": "限用於  適應症。"})))
    assert (status, review) == ("unchanged", False)


def test_first_download_without_existing_pdf(env):
    env.path.unlink()
    assert env.run(FakeResp(pdf()))[0] == "updated"
    assert env.path.read_bytes() == pdf()


def test_request_is_honest_and_does_not_follow_redirects(env):
    env.run(FakeResp(pdf()))
    [(url, kw)] = env.calls
    assert url == un.RULES_PDF_URL and url.startswith("https://www.nhi.gov.tw/")
    assert kw["allow_redirects"] is False and kw.get("verify", True) is True
    assert kw["headers"]["User-Agent"] == "TFDA-DrugSearch/1.0"


# ── 需人工覆核：重跑也不會好，不重試 ────────────────────────────
@pytest.mark.parametrize("resp, reason", [
    # 實測：無效附件網址回 302 轉首頁，不是 404
    (FakeResp(status=302, Location="https://www.nhi.gov.tw/ch/mp-1.html"), "附件網址已失效"),
    (FakeResp(status=403, ctype="text/html"), "下載被拒"),
    (FakeResp(status=404, ctype="text/html"), "下載被拒"),
    (FakeResp(b"<html>Just a moment...</html>", ctype="text/html"), "不是 PDF"),
    (FakeResp(b"<html>error</html>"), "不是 PDF"),
    (FakeResp(pdf("115.12.23"), ctype="application/octet-stream"), "不是 PDF"),
])
def test_bad_source_needs_review(env, resp, reason):
    status, review, summary = env.run(resp)
    assert (status, review) == ("failed", True)
    assert reason in summary and len(env.calls) == 1


@pytest.mark.parametrize("data, reason", [
    (pdf("115.10.22"), "版本倒退"),
    (pdf(edits={"2.3": "限用於新適應症。"}), "條文不同：異動 1 章（2.3）"),
    (pdf(extra=["11.1"]), "條文不同：新增 1 章（11.1）"),
    (pdf(version=None), "抽不到版本日"),
    (pdf("116.12.23"), "疑為誤植"),
    (pdf("115.12.23", n=400), "內容過少"),
    (pdf("115.12.23", pages=299), "內容過少"),
    (pdf("115.12.23", appendix=False), "找不到「附表一」"),
    (pdf("115.12.23", edits={"2.3": "內" * 60_001}), "單章超過 60,000 字：2.3"),
    # 只改到 3,000 字以後：截斷時期比對不到（issue #37）
    (pdf(edits={"2.3": "內" * 4000 + "限用於適應症。"}), "條文不同：異動 1 章（2.3）"),
    (pdf("115.12.23", pages=380), "頁數明顯減少"),
    # 少 13 章（>2%）但同時新增 13 章：淨差為 0 仍須擋下
    (pdf("115.12.23", drop=[f"3.{i}" for i in range(1, 14)], extra=[f"11.{i}" for i in range(1, 14)]),
     "章節明顯缺漏：少了 13 章"),
])
def test_bad_content_needs_review(env, data, reason):
    status, review, summary = env.run(FakeResp(data))
    assert (status, review) == ("failed", True)
    assert reason in summary


def test_chapter_loss_at_limit_is_accepted(env):
    data = pdf("115.12.23", drop=[f"3.{i}" for i in range(1, 13)])      # 12／600＝2%
    assert env.run(FakeResp(data))[0] == "updated"


def test_unparseable_current_pdf_blocks_comparison(env):
    env.path.write_bytes(pdf(version=None))
    status, review, summary = env.run(FakeResp(pdf("115.12.23")))
    assert (status, review) == ("failed", True) and "無從比較" in summary


def test_pdftotext_failure(env, monkeypatch):
    def boom(p):
        raise bd.subprocess.SubprocessError("pdftotext 結束碼 1")
    monkeypatch.setattr(bd, "extract_pdf_text", boom)
    assert env.run(FakeResp(pdf("115.12.23")))[:2] == ("failed", True)


# ── 暫時性失敗：重試，用盡後保留前版但不要求覆核 ────────────────
@pytest.mark.parametrize("bad", [
    requests.ConnectionError("reset"),
    FakeResp(status=503, ctype="text/html"),
    FakeResp(b""),
    FakeResp(pdf("115.12.23")[:5000], length=7_000_000),       # 截斷，長度不符
    FakeResp(pdf("115.12.23")[:5000]),                         # 截斷，長度相符但缺結尾
], ids=["reset", "503", "empty", "short", "no-eof"])
def test_transient_failure_retries(env, bad):
    status, review, _ = env.run(bad)
    assert (status, review) == ("failed", False)
    assert len(env.calls) == un.MAX_RETRIES


def test_recovers_after_transient_failure(env):
    assert env.run(requests.ConnectionError("reset"), FakeResp(pdf("115.12.23")))[0] == "updated"
    assert len(env.calls) == 2


def test_server_text_cannot_inject_output_or_commands(env, capsys):
    loc = "x\nneeds_review=false\n::error::pwn"
    status, review, _ = env.run(FakeResp(status=302, Location=loc))
    assert (status, review) == ("failed", True)
    assert "\n::error::" not in capsys.readouterr().out
