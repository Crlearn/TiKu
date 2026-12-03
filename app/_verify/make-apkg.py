"""造一份「像真实 Anki 导出」的 .apkg，用于实机验证 .apkg 导入。

覆盖：两层卡组、三种题型（标准 / 反转型 / 填空）、图片（含同内容不同名的重复）、
公式（\\( \\) 与 \\[ \\]）、粗体、表格、非图片媒体（应被拒绝并计入报告）。

用法：python make-apkg.py <输出路径>
"""
import json
import os
import sqlite3
import sys
import tempfile
import zipfile

PNG = bytes(
    [
        0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A,
        0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52,
        0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
        0x08, 0x06, 0x00, 0x00, 0x00,
    ]
)

MODELS = {
    "100": {
        "id": 100,
        "name": "Basic (and reversed card)",
        "type": 0,
        "flds": [{"name": "Front", "ord": 0}, {"name": "Back", "ord": 1}],
        "tmpls": [
            {
                "name": "Card 1",
                "ord": 0,
                "qfmt": "{{Front}}",
                "afmt": "{{FrontSide}}<hr id=answer>{{Back}}",
            },
            {
                "name": "Card 2",
                "ord": 1,
                "qfmt": "{{Back}}",
                "afmt": "{{FrontSide}}<hr id=answer>{{Front}}",
            },
        ],
    },
    "200": {
        "id": 200,
        "name": "Cloze",
        "type": 1,
        "flds": [{"name": "Text", "ord": 0}, {"name": "Extra", "ord": 1}],
        "tmpls": [
            {"name": "Cloze", "ord": 0, "qfmt": "{{cloze:Text}}", "afmt": "{{cloze:Text}}"}
        ],
    },
    "300": {
        "id": 300,
        "name": "英语单词",
        "type": 0,
        "flds": [
            {"name": "单词", "ord": 0},
            {"name": "音标", "ord": 1},
            {"name": "释义", "ord": 2},
        ],
        "tmpls": [
            {
                "name": "Card 1",
                "ord": 0,
                "qfmt": "{{单词}}<br>{{音标}}",
                "afmt": "{{FrontSide}}<hr id=answer>{{释义}}",
            }
        ],
    },
}

DECKS = {
    "1": {"id": 1, "name": "语言::英语"},
    "2": {"id": 2, "name": "资料分析"},
}

# (nid, mid, did, tags, flds, 卡片 ord 列表)
NOTES = [
    (
        1001,
        100,
        1,
        " 语法 时态 ",
        [
            "现在完成时：<b>have/has + 过去分词</b><br>例：I <i>have finished</i> it.",
            "表示过去发生、对现在有影响的动作。\\(\\text{since} + \\text{时间点}\\)，"
            "\\[\\text{for} + \\text{时间段}\\]",
        ],
        [0, 1],
    ),
    (
        2001,
        200,
        2,
        "常识",
        [
            "美国首都是 {{c1::华盛顿::城市}}，最大城市是 {{c2::纽约}}。",
            "补充：<img src=\"cat.png\">",
        ],
        [0],
    ),
    (
        3001,
        300,
        1,
        "",
        [
            "apple",
            "/ˈæpl/",
            "苹果；<img src=\"cat-copy.png\">",
        ],
        [0],
    ),
    (
        3002,
        300,
        2,
        "",
        [
            "表格：<table><tr><td>基期</td><td>现期</td></tr><tr><td>100</td><td>120</td></tr></table>",
            "/ˈteɪbl/",
            "表格",
        ],
        [0],
    ),
]


def build(out_path: str) -> None:
    tmp = tempfile.mkdtemp(prefix="anki-build-")
    db_path = os.path.join(tmp, "collection.anki2")
    con = sqlite3.connect(db_path)
    con.executescript(
        """
        CREATE TABLE col (id integer primary key, models text, decks text);
        CREATE TABLE notes (id integer primary key, mid integer, tags text, flds text);
        CREATE TABLE cards (id integer primary key, nid integer, did integer,
                            ord integer, queue integer);
        """
    )
    con.execute(
        "INSERT INTO col (id, models, decks) VALUES (1, ?, ?)",
        (json.dumps(MODELS, ensure_ascii=False), json.dumps(DECKS, ensure_ascii=False)),
    )
    cid = 1
    for nid, mid, did, tags, flds, ords in NOTES:
        con.execute(
            "INSERT INTO notes (id, mid, tags, flds) VALUES (?, ?, ?, ?)",
            (nid, mid, tags, "\x1f".join(flds)),
        )
        for ord_ in ords:
            con.execute(
                "INSERT INTO cards (id, nid, did, ord, queue) VALUES (?, ?, ?, ?, 0)",
                (cid, nid, did, ord_),
            )
            cid += 1
    con.commit()
    con.close()

    media = {
        "0": "cat.png",
        "1": "cat-copy.png",  # 内容相同、名字不同：应只落一份
        "2": "theme.mp3",  # 非图片：应计入「不支持」
    }
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as z:
        z.write(db_path, "collection.anki2")
        z.writestr("media", json.dumps(media))
        z.writestr("0", PNG)
        z.writestr("1", PNG)
        z.writestr("2", b"ID3\x03\x00\x00\x00fake-mp3")
    print("wrote", out_path, os.path.getsize(out_path), "bytes")


if __name__ == "__main__":
    build(sys.argv[1])
