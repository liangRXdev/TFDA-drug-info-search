"""issue #41：每個來源章號都要有查找結果；來源缺章與資料異常分開處理。離線、合成資料。"""
import json
from pathlib import Path

import pytest

import build_data as bd

FX = json.loads((Path(__file__).parent / "fixtures" / "chapter_status.json").read_text(encoding="utf-8"))
LIB = FX["chapters"]


def _lic(n):
    return f"衛署藥製字第{n:06d}號"


def _nhi(code, chapter="", link=""):
    return {"藥品代號": code, "給付規定章節": chapter, "給付規定章節連結": link, "藥品代碼超連結": "",
            "藥品中文名稱": "X", "藥品英文名稱": "X", "成分": "AMLODIPINE",
            "有效起日": "1100101", "有效迄日": "9991231", "ATC代碼": "", "支付價": "10"}


@pytest.fixture
def run(monkeypatch, tmp_path):
    def _run(chapters):
        monkeypatch.chdir(tmp_path)
        nhi = [_nhi(f"AC{n:05d}100") for n in range(1000, 1600)]    # 健保索引須 >1000 鍵
        nhi += [_nhi(f"AC{c['n']:05d}100", c["raw"], c["link"]) for c in FX["cases"] if c["raw"] is not None]
        fda = {
            bd.API_37: [{"許可證字號": _lic(c["n"]), "中文品名": c["name"], "英文品名": "TESTDRUG", "適應症": "",
                         "主成分": "AMLODIPINE", "用法用量": "", "許可證種類": "", "劑型": "錠劑"} for c in FX["cases"]],
            bd.API_39: [{"許可證字號": _lic(1), "仿單圖檔連結": "https://www.fda.gov.tw/a.pdf", "外盒圖檔連結": ""}],
            bd.API_42: [{"許可證字號": _lic(1), "外觀圖檔連結": "https://www.fda.gov.tw/a.jpg"}],
        }
        monkeypatch.setattr(bd, "fetch_fda_json", lambda url, label: fda[url])
        monkeypatch.setattr(bd, "fetch_nhi_csv", lambda url, label: nhi)
        monkeypatch.setattr(bd, "fetch_nhi_chapters", lambda: (chapters, None))
        bd.main()
        return json.loads((tmp_path / bd.OUTPUT_FILE).read_text(encoding="utf-8"))
    return _run


def test_main_records_every_source_chapter(run, capsys):
    out = run(LIB)
    items = {i["chName"]: i for i in out["data"]}
    for c in FX["cases"]:
        item = items[c["name"]]
        assert item["chapterDetails"] == c["chapterDetails"], c["name"]
        assert item["nhiChapter"] == (c["raw"] or "")
        assert item["nhiChapterLink"] == c["link"]
        assert item["isNhi"] is (c["raw"] is not None)
    assert out["chapters"] == LIB, "查無條文的章號不可出現在條文庫"
    assert "來源章號查無條文：1 章，影響 2 個品項：9.9.9（2）" in capsys.readouterr().out


def test_empty_library_aborts_instead_of_reporting_missing(run, tmp_path):
    """章節庫為空是解析失敗，不可把每一章都標成「來源缺章」發布。"""
    assert bd.lookup_chapter("2.6.1", {}) == []
    with pytest.raises(SystemExit):
        run({})
    assert not (tmp_path / bd.OUTPUT_FILE).exists()


@pytest.mark.parametrize("bad", [
    lambda s, c: [],                                                        # 整筆漏記
    lambda s, c: [d for d in LOOKUP(s, c) if not d.get("missing")],         # 只略過缺章（#41 之前的行為）
    lambda s, c: [{"chapter": n, "missing": True} for n in bd.split_chapter_numbers(s)],   # 有條文卻標缺章
])
def test_main_aborts_on_inconsistent_records(run, monkeypatch, tmp_path, bad):
    monkeypatch.setattr(bd, "lookup_chapter", bad)
    with pytest.raises(ValueError):
        run(LIB)
    assert not (tmp_path / bd.OUTPUT_FILE).exists(), "須在寫檔前中止"


LOOKUP = bd.lookup_chapter


PARENTS = {n: {"title": n, "content": n} for n in ("2", "2.1", "2.1.5", "3.1")}


def _check(raw, *details, chapters=PARENTS):
    bd.check_chapter_records([{"licenseNumber": "L", "nhiChapter": raw, "chapterDetails": list(details)}], chapters)


@pytest.mark.parametrize("raw,detail", [
    ("2.1.5", {"chapter": "2.1.5"}),
    ("2.1.5.2", {"chapter": "2.1.5.2", "matched": "2.1.5"}),
    ("2.15", {"chapter": "2.15", "matched": "2"}),          # 2.1 是字串前綴，但不是 2.15 的上層
    ("3.10", {"chapter": "3.10", "missing": True}),         # 同理，3.1 不是 3.10 的上層
])
def test_check_accepts_the_only_valid_record(raw, detail):
    _check(raw, detail)
    assert bd.chapter_refs(bd.lookup_chapter(raw, PARENTS)) == [detail]


@pytest.mark.parametrize("raw,detail", [
    ("2.1.5.2", {"chapter": "2.1.5.2", "matched": "2.1"}),                       # 不是最近的上層
    ("2.1.5.2", {"chapter": "2.1.5.2", "matched": "3.1"}),                       # 存在，但不是上層
    ("2.1.5.2", {"chapter": "2.1.5.2", "matched": "2.1.5.1"}),                   # 不存在
    ("2.1.5.2", {"chapter": "2.1.5.2", "matched": "2.1.5.2"}),                   # 自己
    ("2.15", {"chapter": "2.15", "matched": "2.1"}),                             # 只是字串前綴
    ("2.1.5.2", {"chapter": "2.1.5.2", "missing": True}),                        # 有可用上層卻標缺章
    ("2.1.5.2", {"chapter": "2.1.5.2", "matched": "2.1.5", "missing": True}),    # 並存
    ("3.10", {"chapter": "3.10", "matched": "3.1", "missing": True}),            # 並存（確實缺章）
    ("2.1.5.2", {"chapter": "2.1.5.2", "matched": "2.1.5", "missing": False}),   # missing 只能是 True 或不存在
    ("2.1.5", {"chapter": "2.1.5", "matched": "2.1"}),                           # 有原章卻退回上層
    ("2.1.5", {"chapter": "2.1.5", "missing": True}),                            # 有原章卻標缺章
    ("3.10", {"chapter": "3.10"}),                                               # 缺章卻當成原章命中
])
def test_check_rejects_invalid_records(raw, detail):
    with pytest.raises(ValueError, match="與章節庫不符"):
        _check(raw, detail)


def test_check_rejects_omitted_records_even_with_empty_library():
    with pytest.raises(ValueError, match="不一致"):
        _check("2.1.5", chapters={})


def test_missing_flag_does_not_relax_dangling_reference_check():
    items = [{"chapterDetails": [{"chapter": "9.9.9", "missing": True}, {"chapter": "2.6.1"}]}]
    assert list(bd.referenced_chapters(items, LIB)) == ["2.6.1"]
    for dangling in ({"chapter": "9.9.9"}, {"chapter": "2.6.1.5", "matched": "2.6"}):
        with pytest.raises(KeyError):
            bd.referenced_chapters([{"chapterDetails": [dangling]}], LIB)


@pytest.mark.parametrize("raw,nums", FX["splitNumbers"])
def test_split_chapter_numbers(raw, nums):
    assert bd.split_chapter_numbers(raw) == nums
