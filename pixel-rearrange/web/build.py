from pathlib import Path
import re

root = Path(__file__).resolve().parent
template = (root / "index.html").read_text(encoding="utf-8")
modules = []
for name in ("sim", "renderer", "gif", "main"):
    source = (root / "js" / f"{name}.js").read_text(encoding="utf-8")
    source = re.sub(r"^import .*?;\n", "", source, flags=re.MULTILINE)
    modules.append(re.sub(r"^export ", "", source, flags=re.MULTILINE))
license_text = (root / "LICENSE").read_text(encoding="utf-8")
original_license = (root.parent / "LICENSE").read_text(encoding="utf-8")
license_comment = f"<!--\n{license_text}\n{original_license}\n-->"
page = template.replace("/* CSS */", (root / "css/style.css").read_text(encoding="utf-8"))
page = page.replace("/* WORKER */", (root / "js/worker.js").read_text(encoding="utf-8"))
page = page.replace("/* APP */", "\n".join(modules))
page = page.replace("<!doctype html>", f"<!doctype html>\n{license_comment}")
(root.parent / "像素重排.html").write_text(page, encoding="utf-8")
