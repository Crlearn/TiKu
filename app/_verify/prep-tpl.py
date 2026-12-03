"""给 P1-7 造一份含条件块 / FrontSide / cloze 的实机数据。

程序自己建的库（内置题型齐全），这里只补一个自定义题型和几张卡：

- 「条件模板」QA 题型：正面 `{{问题}}`，背面 `{{FrontSide}}` + 答案 +
  `{{#解析}}…{{/解析}}` + `{{^解析}}（暂无解析）{{/解析}}` + 一个不存在的字段
- 卡 1：解析有内容 → 条件块显示
- 卡 2：解析为空 → 走反向块
- 「填空模板」CLOZE 题型：`{{cloze:内容}}`，两组填空

用法：python prep-tpl.py <数据目录>
"""
import json
import os
import sqlite3
import sys
import time
import uuid

data_dir = sys.argv[1]
db_path = os.path.join(data_dir, "tiku.db")
if not os.path.exists(db_path):
    sys.exit(f"先让程序建库：{db_path} 不存在")

now = int(time.time() * 1000)


def uid():
    return str(uuid.uuid4())


def doc(*blocks):
    return {"type": "doc", "content": list(blocks)}


def para(text):
    """真实存储是 `{type:"doc", content:[段落]}`；只给段落会渲染成空白。"""
    block = (
        {"type": "paragraph", "content": [{"type": "text", "text": text}]}
        if text
        else {"type": "paragraph"}
    )
    return {"type": "doc", "content": [block]}


con = sqlite3.connect(db_path)
con.execute("PRAGMA foreign_keys = ON")

# 幂等：先清掉上次造的数据
for t in ("review", "card", "notetype", "deck"):
    con.execute(f"DELETE FROM {t}")

deck_id = uid()
con.execute(
    "INSERT INTO deck (id, name, parent_id, path, depth, sort_key, created_at, updated_at)"
    " VALUES (?, ?, NULL, ?, 0, ?, ?, ?)",
    (deck_id, "模板验证", f"/{deck_id}/", "a0", now, now),
)

qa_id = uid()
con.execute(
    "INSERT INTO notetype (id, name, type, fields, templates, created_at, updated_at)"
    " VALUES (?, ?, 'QA', ?, ?, ?, ?)",
    (
        qa_id,
        "条件模板",
        json.dumps(
            [{"name": "问题", "order": 0}, {"name": "答案", "order": 1},
             {"name": "解析", "order": 2}],
            ensure_ascii=False,
        ),
        json.dumps(
            [
                {
                    "name": "Card 1",
                    "front": "{{问题}}",
                    "back": "{{FrontSide}}\n\n答案：{{答案}}"
                            "{{#解析}}\n\n解析：{{解析}}{{/解析}}"
                            "{{^解析}}\n\n（暂无解析）{{/解析}}"
                            "{{#不存在的字段}}不该出现{{/不存在的字段}}",
                }
            ],
            ensure_ascii=False,
        ),
        now,
        now,
    ),
)

cloze_id = uid()
con.execute(
    "INSERT INTO notetype (id, name, type, fields, templates, created_at, updated_at)"
    " VALUES (?, ?, 'CLOZE', ?, ?, ?, ?)",
    (
        cloze_id,
        "填空模板",
        json.dumps([{"name": "内容", "order": 0}], ensure_ascii=False),
        json.dumps(
            [{"name": "Card 1", "front": "{{cloze:内容}}", "back": "{{cloze:内容}}"}],
            ensure_ascii=False,
        ),
        now,
        now,
    ),
)


def add_card(notetype_id, fields, gids):
    cid = uid()
    con.execute(
        "INSERT INTO card (id, deck_id, notetype_id, fields, tags, sort_key, created_at, updated_at)"
        " VALUES (?, ?, ?, ?, '[]', ?, ?, ?)",
        (cid, deck_id, notetype_id, json.dumps(fields, ensure_ascii=False), "a0", now, now),
    )
    for gid in gids:
        con.execute(
            "INSERT INTO review (card_id, cloze_gid, interval, ease_factor, due_date,"
            " repetitions, state, created_at, updated_at)"
            " VALUES (?, ?, 0, 2.5, 0, 0, 'new', ?, ?)",
            (cid, gid, now, now),
        )
    return cid


add_card(qa_id, {"问题": para("有解析的卡：1+1=？"), "答案": para("2"),
                "解析": para("送分题")}, [-1])
add_card(qa_id, {"问题": para("没解析的卡：2+2=？"), "答案": para("4"), "解析": para("")}, [-1])
add_card(
    cloze_id,
    {"内容": doc({"type": "paragraph", "content": [
        {"type": "text", "text": "比重差 "},
        {"type": "cloze", "attrs": {"gid": 1}, "content": [{"type": "text", "text": "小于"}]},
        {"type": "text", "text": " 增长率差 "},
        {"type": "cloze", "attrs": {"gid": 2, "hint": "方向"},
         "content": [{"type": "text", "text": "下降"}]},
    ]})},
    [1, 2],
)

con.commit()
print("deck", deck_id)
print("cards", con.execute("select count(*) from card").fetchone()[0])
print("units", con.execute("select count(*) from review").fetchone()[0])
con.close()
