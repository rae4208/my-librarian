#!/usr/bin/env python3
"""Chuẩn bị target/ipad-ui: giao diện iPad/Android phẳng một thư mục (frontendDist của crates/ipad).

Chép ui/ipad/* + file dùng chung ở ui/ (styles, reader, ui-kit, vendor), sửa đường dẫn
`../` thành `./`. Chạy trước khi build Android/iOS, cả ở máy local lẫn CI.
"""
import pathlib
import shutil

ROOT = pathlib.Path(__file__).resolve().parent.parent
UI = ROOT / "ui"
OUT = ROOT / "target/ipad-ui"

if OUT.exists():
    shutil.rmtree(OUT)
OUT.mkdir(parents=True)

for name in ["index.html", "ipad.css", "ipad.js"]:
    text = (UI / "ipad" / name).read_text()
    text = text.replace("../styles.css", "./styles.css")
    text = text.replace("../reader.css", "./reader.css")
    text = text.replace("../ui-kit.js", "./ui-kit.js")
    text = text.replace("../reader.js", "./reader.js")
    (OUT / name).write_text(text)

for name in ["styles.css", "reader.css", "reader.js", "ui-kit.js"]:
    shutil.copy2(UI / name, OUT / name)
shutil.copytree(UI / "vendor", OUT / "vendor")
print(f"ipad-ui sẵn sàng ở {OUT}")
