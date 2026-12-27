# apply_ecdict_defs.py · 2026-12-27
"""
apply_ecdict_defs.py — 把「无 senses」词组条目的 defs 换成 ECDICT（1.0.28, MIT）的中文释义。

背景（2026-12-27 Ferrari 裁）：
  词组词典 3,297 条里，只有 320 条有 senses；其余 2,977 条只有扁平 defs，
  来源是外部 SAT 词表（「权属待核」）。评估 ECDICT（MIT，3,402,564 条）能查到其中
  2,906 条的中文 translation（97.6%），Ferrari 裁「换」：
  · 2,906 条：defs ← ECDICT translation（去掉 [医]/[计] 等领域标，按 ;／； 拆义项，去重，至多 4 条）
  · 71 条：ECDICT 查不到 → 原样保留（仍「来源待核」）
  有 senses 的 320 条不动。

数据源：ECDICT 1.0.28 sqlite，npm 包 cdict_query@1.0.2 的 db/cdictfull.db
（sha256 dc2035e43a69c0b943b1ab07913848e24b5c4b0a529934c630f4c2ffbeaceb4f；见 reader/THIRD_PARTY.md）。
表 stardict(word, phonetic, translation, tag, bnc, frq, exchange) —— 按 word COLLATE NOCASE 精确查。

用法：
  python apply_ecdict_defs.py --db <cdictfull.db> --phrases <phrases.json> [--out <phrases.json>]
  不给 --out 就原地覆盖 --phrases。
"""

import argparse
import json
import re
import sqlite3

TAG_RE = re.compile(r'^\[\s*[^\[\]]{1,8}\s*\]\s*')


def to_defs(trans):
    """ECDICT translation → defs 数组：去领域标、按 ;／； 拆义项、去重、至多 4 条。"""
    lines = [l.strip() for l in str(trans or '').split('\n') if l.strip()]
    out = []
    for line in lines:
        line = TAG_RE.sub('', line).strip()
        for part in re.split(r'[;；]', line):
            part = part.strip().strip(',，').strip()
            if part and part not in out:
                out.append(part)
    return out[:4]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--db', required=True, help='cdictfull.db (ECDICT 1.0.28)')
    ap.add_argument('--phrases', required=True, help='phrases.json')
    ap.add_argument('--out', default=None, help='输出路径（默认覆盖 --phrases）')
    a = ap.parse_args()

    ph = json.load(open(a.phrases, encoding='utf-8'))
    con = sqlite3.connect(a.db)
    changed = 0
    miss = []
    for k, v in ph.items():
        if v.get('senses'):
            continue
        r = con.execute('SELECT translation FROM stardict WHERE word=? COLLATE NOCASE LIMIT 1', (k,)).fetchone()
        tr = (r[0] or '').strip() if r else ''
        nd = to_defs(tr)
        if not nd:
            miss.append(k)
            continue
        v['defs'] = nd
        changed += 1

    out = a.out or a.phrases
    with open(out, 'w', encoding='utf-8') as f:
        json.dump(ph, f, ensure_ascii=False, separators=(',', ':'))
    print(json.dumps({'changed': changed, 'kept_original': len(miss)}, ensure_ascii=False))


if __name__ == '__main__':
    main()
