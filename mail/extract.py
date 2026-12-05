#!/usr/bin/env python3
"""extract: turn archived attachments into Markdown and make their text searchable.

Phase 2 of context-v/specs/Attachments-as-First-Class-Mail.md, the part that
needs no models. Standard library only: plain text, Markdown, CSV, HTML, and
the Office Open XML files (Word, Excel, PowerPoint) are read deterministically.
PDFs and the old binary Office formats are left `pending` for a Docling pass;
images and archives are marked `skipped` with a reason; calendar invites are
left for the calendar parser.

Each attachment is converted in its own child process with a time and memory
limit, so a hostile file can only fail itself. Timeouts, crashes, encrypted or
broken files are recorded as `failed` with a short reason and never retried
unless asked (--retry-failed). A document with no text is `skipped`.

The Markdown goes to attachments/<sha[:2]>/<sha>.md in the mail data folder,
written atomically, owner-only. kay-os writes the frontmatter; the document's
text is only ever in the body. The text also goes into the attachments_fts
table, which `kaymail.py search` and the MCP's search_mail read.

Prints counts only: never filenames or contents.

  python3 mail/extract.py                 # everything pending
  python3 mail/extract.py --limit 200 --since 2025-01-01
  python3 mail/extract.py --retry-failed
"""

import argparse
import csv
import datetime
import html.parser
import io
import json
import os
import re
import subprocess
import sys
import zipfile
from pathlib import Path, PurePosixPath
from xml.etree import ElementTree

sys.path.insert(0, str(Path(__file__).resolve().parent))
import kaymail  # noqa: E402

EXTRACTOR = "kay-stdlib"
EXTRACTOR_VERSION = "1"
DEFAULT_TIMEOUT = 60          # seconds per attachment
DEFAULT_MEMORY = 2 << 30      # bytes of address space per child
MAX_MARKDOWN_CHARS = 2_000_000
MAX_ZIP_MEMBER_BYTES = 64 << 20   # one XML part, uncompressed
MAX_ZIP_TOTAL_BYTES = 256 << 20   # all parts read from one file
MAX_ROWS = 5_000                  # per sheet or CSV
MAX_COLS = 100

DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation"
FORMATS = {  # format: (content types, filename suffixes)
    "docx": ((DOCX, "application/vnd.ms-word.document.macroenabled.12"), (".docx", ".docm")),
    "xlsx": ((XLSX, "application/vnd.ms-excel.sheet.macroenabled.12"), (".xlsx", ".xlsm")),
    "pptx": ((PPTX, "application/vnd.ms-powerpoint.presentation.macroenabled.12"), (".pptx", ".pptm")),
    "html": (("text/html", "application/xhtml+xml"), (".html", ".htm", ".xhtml")),
    "csv": (("text/csv",), (".csv",)),
    "markdown": (("text/markdown",), (".md", ".markdown")),
    "text": (("text/plain",), (".txt", ".text")),
}

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
P = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
S = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
PR = "{http://schemas.openxmlformats.org/package/2006/relationships}"


class ExtractError(Exception):
    """A reason a file can't be read. The message never quotes the file."""


# ---------------------------------------------------------------- choosing a reader

def format_of(content_type, suffix):
    """Which reader handles this file, or None when it needs another extractor (PDF, .doc, ...)."""
    ctype = (content_type or "").lower()
    for name, (types, _) in FORMATS.items():
        if ctype in types:
            return name
    if ctype in ("application/zip", "application/octet-stream", "application/x-zip-compressed", "") or ctype.startswith("text/"):
        for name, (_, suffixes) in FORMATS.items():
            if suffix in suffixes:
                return name
    return None


# ---------------------------------------------------------------- readers

def decode_text(data):
    """Bytes as text: UTF-8 (with or without a BOM), UTF-16 with a BOM, else Windows-1252."""
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", errors="replace")
    try:
        return data.decode("utf-8-sig")
    except UnicodeDecodeError:
        return data.decode("cp1252", errors="replace")


def cell(text):
    """One Markdown table cell: no pipes or line breaks to break the row."""
    return " ".join(str(text).split()).replace("|", "\\|")


def table(rows):
    """Rows of cells as a Markdown table, the first row as its header."""
    rows = [r for r in rows if any(str(c).strip() for c in r)]
    if not rows:
        return ""
    width = min(max(len(r) for r in rows), MAX_COLS)
    lines = []
    for i, row in enumerate(rows):
        cells = [cell(c) for c in row[:width]] + [""] * (width - min(len(row), width))
        lines.append("| " + " | ".join(cells) + " |")
        if i == 0:
            lines.append("|" + " --- |" * width)
    return "\n".join(lines)


def read_text(data):
    return decode_text(data).replace("\r\n", "\n").replace("\r", "\n")


def read_csv(data):
    text = read_text(data)
    try:
        dialect = csv.Sniffer().sniff(text[:8192], delimiters=",;\t|")
    except csv.Error:
        dialect = csv.excel
    rows, cut = [], False
    for i, row in enumerate(csv.reader(io.StringIO(text), dialect)):
        if i >= MAX_ROWS:
            cut = True
            break
        rows.append(row)
    out = table(rows)
    return out + (f"\n\n[... cut at {MAX_ROWS} rows]" if cut else "")


class HtmlToMarkdown(html.parser.HTMLParser):
    """Visible text with its block structure: headings, paragraphs, list items, table rows."""

    BLOCKS = {"p", "div", "section", "article", "header", "footer", "blockquote", "pre", "ul", "ol", "table", "br", "hr"}
    HIDDEN = {"script", "style", "head", "title", "template", "noscript"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out, self.hidden, self.row = [], 0, None

    def handle_starttag(self, tag, attrs):
        if tag in self.HIDDEN:
            self.hidden += 1
        elif tag in self.BLOCKS:
            self.out.append("\n\n")
        elif re.fullmatch(r"h[1-6]", tag):
            self.out.append("\n\n" + "#" * int(tag[1]) + " ")
        elif tag == "li":
            self.out.append("\n- ")
        elif tag == "tr":
            self.row = []
        elif tag in ("td", "th") and self.row is not None:
            self.row.append("")

    def handle_endtag(self, tag):
        if tag in self.HIDDEN and self.hidden:
            self.hidden -= 1
        elif re.fullmatch(r"h[1-6]", tag) or tag in self.BLOCKS:
            self.out.append("\n\n")
        elif tag == "tr" and self.row is not None:
            self.out.append("\n| " + " | ".join(cell(c) for c in self.row) + " |")
            self.row = None

    def handle_data(self, data):
        if self.hidden:
            return
        if self.row is not None and self.row:
            self.row[-1] += data
        else:
            self.out.append(re.sub(r"\s+", " ", data))


def read_html(data):
    parser = HtmlToMarkdown()
    parser.feed(decode_text(data))
    parser.close()
    lines = [line.strip() for line in "".join(parser.out).split("\n")]
    return re.sub(r"\n{3,}", "\n\n", "\n".join(lines))


class Package:
    """An Office Open XML file: a zip of XML parts, read with size limits and no DTDs."""

    def __init__(self, data):
        try:
            self.zip = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile as err:
            raise ExtractError("not a readable Office file (encrypted, old format, or damaged)") from err
        self.names = set(self.zip.namelist())
        self.read_total = 0

    def has(self, name):
        return name in self.names

    def xml(self, name):
        try:
            info = self.zip.getinfo(name)
        except KeyError as err:
            raise ExtractError(f"missing part {name}") from err
        if info.file_size > MAX_ZIP_MEMBER_BYTES:
            raise ExtractError("a part is too large to read")
        with self.zip.open(info) as handle:
            raw = handle.read(MAX_ZIP_MEMBER_BYTES + 1)  # the declared size can lie
        if len(raw) > MAX_ZIP_MEMBER_BYTES:
            raise ExtractError("a part is too large to read")
        self.read_total += len(raw)
        if self.read_total > MAX_ZIP_TOTAL_BYTES:
            raise ExtractError("the file expands to too much data")
        # Office XML never declares a DTD; refusing one rules out entity expansion.
        if re.search(rb"<!(DOCTYPE|ENTITY)", raw, re.IGNORECASE):
            raise ExtractError("a part declares a DTD")
        try:
            return ElementTree.fromstring(raw)
        except ElementTree.ParseError as err:
            raise ExtractError("a part isn't well-formed XML") from err

    def rels(self, part):
        """Relationship id -> target part path, for one part."""
        path = PurePosixPath(part)
        rels_name = str(path.parent / "_rels" / f"{path.name}.rels")
        if not self.has(rels_name):
            return {}
        out = {}
        for rel in self.xml(rels_name).iter(f"{PR}Relationship"):
            target = rel.get("Target", "")
            if rel.get("TargetMode") == "External":
                continue
            resolved = target.lstrip("/") if target.startswith("/") else str(path.parent / target)
            out[rel.get("Id")] = os.path.normpath(resolved).replace(os.sep, "/")
        return out


def docx_paragraph(p):
    """A Word paragraph's text, with its heading level or list marker."""
    parts = []
    for node in p.iter():
        if node.tag == f"{W}t" and node.text:
            parts.append(node.text)
        elif node.tag == f"{W}tab":
            parts.append("\t")
        elif node.tag in (f"{W}br", f"{W}cr"):
            parts.append("\n")
    text = "".join(parts).strip()
    if not text:
        return ""
    style = p.find(f"{W}pPr/{W}pStyle")
    name = (style.get(f"{W}val") or "") if style is not None else ""
    level = re.fullmatch(r"(?i)heading\s?([1-6])", name)
    if level:
        return "#" * int(level.group(1)) + " " + " ".join(text.split())
    if name.lower() == "title":
        return "# " + " ".join(text.split())
    if p.find(f"{W}pPr/{W}numPr") is not None:
        return "- " + text
    return text


def docx_blocks(parent):
    for child in parent:
        if child.tag == f"{W}p":
            yield docx_paragraph(child)
        elif child.tag == f"{W}tbl":
            rows = []
            for tr in child.iter(f"{W}tr"):
                rows.append([" ".join(filter(None, (docx_paragraph(p) for p in tc.iter(f"{W}p"))))
                             for tc in tr.findall(f"{W}tc")])
            yield table(rows)
        elif child.tag in (f"{W}sdt", f"{W}sdtContent", f"{W}customXml", f"{W}smartTag"):
            yield from docx_blocks(child)


def read_docx(data):
    pkg = Package(data)
    body = pkg.xml("word/document.xml").find(f"{W}body")
    if body is None:
        raise ExtractError("no document body")
    return "\n\n".join(b for b in docx_blocks(body) if b), None


def slide_order(pkg):
    """Slide parts in the order the presentation shows them."""
    if pkg.has("ppt/presentation.xml"):
        rels = pkg.rels("ppt/presentation.xml")
        ordered = [rels.get(s.get(f"{R}id")) for s in pkg.xml("ppt/presentation.xml").iter(f"{P}sldId")]
        ordered = [s for s in ordered if s and pkg.has(s)]
        if ordered:
            return ordered
    numbered = [n for n in pkg.names if re.fullmatch(r"ppt/slides/slide\d+\.xml", n)]
    return sorted(numbered, key=lambda n: int(re.search(r"(\d+)\.xml$", n).group(1)))


def drawing_paragraph(p):
    parts = []
    for node in p.iter():
        if node.tag == f"{A}t" and node.text:
            parts.append(node.text)
        elif node.tag == f"{A}br":
            parts.append("\n")
    return "".join(parts).strip()


def read_pptx(data):
    pkg = Package(data)
    slides = slide_order(pkg)
    out = []
    for n, part in enumerate(slides, 1):
        root = pkg.xml(part)
        lines = []
        tables = {id(t) for t in root.iter(f"{A}tbl")}
        in_table = {id(p) for t in root.iter(f"{A}tbl") for p in t.iter(f"{A}p")}
        for node in root.iter():
            if id(node) in tables:
                rows = [[" ".join(filter(None, (drawing_paragraph(p) for p in tc.iter(f"{A}p"))))
                         for tc in tr.findall(f"{A}tc")] for tr in node.iter(f"{A}tr")]
                lines.append(table(rows))
            elif node.tag == f"{A}p" and id(node) not in in_table:
                text = drawing_paragraph(node)
                if text:
                    lines.append(text)
        out.append(f"## Slide {n}\n\n" + "\n\n".join(lines) if lines else f"## Slide {n}")
    return "\n\n".join(out), len(slides)


def column_index(ref):
    letters = re.match(r"[A-Z]+", ref or "")
    if not letters:
        return None
    n = 0
    for ch in letters.group(0):
        n = n * 26 + (ord(ch) - 64)
    return n - 1


def shared_strings(pkg):
    if not pkg.has("xl/sharedStrings.xml"):
        return []
    return ["".join(t.text or "" for t in si.iter(f"{S}t")) for si in pkg.xml("xl/sharedStrings.xml").iter(f"{S}si")]


def cell_value(c, strings):
    kind = c.get("t")
    if kind == "inlineStr":
        return "".join(t.text or "" for t in c.iter(f"{S}t"))
    v = c.find(f"{S}v")
    value = v.text if v is not None and v.text is not None else ""
    if kind == "s":
        try:
            return strings[int(value)]
        except (ValueError, IndexError):
            return ""
    if kind == "b":
        return {"1": "TRUE", "0": "FALSE"}.get(value, value)
    return value  # numbers as stored; dates are numbers until a style says otherwise


def read_xlsx(data):
    pkg = Package(data)
    strings = shared_strings(pkg)
    rels = pkg.rels("xl/workbook.xml")
    out = []
    for sheet in pkg.xml("xl/workbook.xml").iter(f"{S}sheet"):
        part = rels.get(sheet.get(f"{R}id"))
        if not part or not pkg.has(part):
            continue
        grid, cut = [], False
        for r, row in enumerate(pkg.xml(part).iter(f"{S}row")):
            if r >= MAX_ROWS:
                cut = True
                break
            cells = {}
            for i, c in enumerate(row.findall(f"{S}c")):
                col = column_index(c.get("r"))
                col = i if col is None else col
                if col < MAX_COLS:
                    cells[col] = cell_value(c, strings)
            if cells:
                grid.append([cells.get(i, "") for i in range(max(cells) + 1)])
        name = " ".join((sheet.get("name") or "Sheet").split())
        body = table(grid) + (f"\n\n[... cut at {MAX_ROWS} rows]" if cut else "")
        out.append(f"## {name}\n\n{body}".rstrip())
    return "\n\n".join(out), None


READERS = {
    "docx": read_docx,
    "xlsx": read_xlsx,
    "pptx": read_pptx,
    "html": lambda d: (read_html(d), None),
    "csv": lambda d: (read_csv(d), None),
    "markdown": lambda d: (read_text(d), None),
    "text": lambda d: (read_text(d), None),
}


def convert(fmt, data):
    """(markdown, pages) for one file. Raises ExtractError with a reason that never quotes the file."""
    text, pages = READERS[fmt](data)
    text = re.sub(r"[ \t]+\n", "\n", text).strip()
    if len(text) > MAX_MARKDOWN_CHARS:
        text = text[:MAX_MARKDOWN_CHARS] + f"\n\n[... cut at {MAX_MARKDOWN_CHARS} characters]"
    return text, pages


# ---------------------------------------------------------------- the child process

def child_main():
    """Read {"format": ...} and a newline, then the file's bytes, from stdin; print one JSON result."""
    stdin = sys.stdin.buffer.read()
    header, _, data = stdin.partition(b"\n")
    fmt = json.loads(header)["format"]
    try:
        text, pages = convert(fmt, data)
        result = {"ok": True, "markdown": text, "pages": pages}
    except ExtractError as err:
        result = {"ok": False, "error": str(err)}
    except (RecursionError, MemoryError) as err:
        result = {"ok": False, "error": f"too complex to read ({type(err).__name__})"}
    except Exception as err:  # noqa: BLE001 - report the kind of failure, never the file
        result = {"ok": False, "error": f"reader failed ({type(err).__name__})"}
    sys.stdout.write(json.dumps(result, ensure_ascii=False))


def limit_child(memory):
    def apply():
        try:
            import resource
            resource.setrlimit(resource.RLIMIT_AS, (memory, memory))
        except (ImportError, ValueError, OSError):
            pass  # not enforced on every system; the time limit still holds
    return apply


def convert_isolated(fmt, data, timeout=DEFAULT_TIMEOUT, memory=DEFAULT_MEMORY):
    """convert() in a child process with a time and memory limit. Returns (markdown, pages) or raises ExtractError."""
    try:
        done = subprocess.run(
            [sys.executable, "-I", str(Path(__file__).resolve()), "--child"],
            input=json.dumps({"format": fmt}).encode() + b"\n" + data,
            capture_output=True, timeout=timeout, preexec_fn=limit_child(memory) if os.name == "posix" else None,
        )
    except subprocess.TimeoutExpired as err:
        raise ExtractError(f"timed out after {timeout} s") from err
    if done.returncode != 0:
        raise ExtractError(f"reader crashed (exit {done.returncode})")
    try:
        result = json.loads(done.stdout)
    except json.JSONDecodeError as err:
        raise ExtractError("reader gave no result") from err
    if not result.get("ok"):
        raise ExtractError(result.get("error") or "reader failed")
    return result["markdown"], result.get("pages")


# ---------------------------------------------------------------- the archive side

def now_iso():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="seconds")


def sources(db, attachment_id):
    """(filenames, message ids) of the primary messages an attachment arrived on, oldest first."""
    rows = db.execute(
        """SELECT m.id, ma.filename FROM message_attachments ma JOIN messages m ON m.id = ma.message_id
           WHERE ma.attachment_id=? AND m.is_primary=1 ORDER BY m.date, m.id""", (attachment_id,)).fetchall()
    filenames = list(dict.fromkeys(r["filename"] for r in rows if r["filename"]))
    messages = list(dict.fromkeys(r["id"] for r in rows))
    return filenames, messages


def frontmatter(row, filenames, messages, pages, extracted_at):
    """Written by kay-os. Every value is JSON, which is valid YAML, so a sender's filename can't break out."""
    fields = {
        "sha256": row["sha256"], "content_type": row["content_type"], "size": row["size"], "pages": pages,
        "filenames": filenames, "first_seen": row["first_seen"], "messages": messages,
        "extractor": EXTRACTOR, "extractor_version": EXTRACTOR_VERSION, "extracted_at": extracted_at,
    }
    return "---\n" + "".join(f"{k}: {json.dumps(v, ensure_ascii=False)}\n" for k, v in fields.items()) + "---\n\n"


def write_private(path, text):
    kaymail.private_dir(path.parent)
    temp = path.with_suffix(".tmp")
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        handle.write(text)
    temp.replace(path)


def mark(db, attachment_id, status, error=None, pages=None, chars=None, extracted_at=None):
    db.execute(
        """UPDATE attachments SET extract_status=?, extract_error=?, extractor=?, extractor_version=?,
               extracted_at=?, pages=?, chars=? WHERE id=?""",
        (status, error, EXTRACTOR if status in ("done", "failed") else None,
         EXTRACTOR_VERSION if status in ("done", "failed") else None,
         extracted_at or now_iso(), pages, chars, attachment_id))


def candidates(db, retry_failed=False, since=None):
    statuses = ("pending", "failed") if retry_failed else ("pending",)
    sql = (f"""SELECT id, sha256, content_type, size, kind, first_seen FROM attachments
               WHERE is_noise=0 AND kind IN ('document', 'image', 'archive')
               AND extract_status IN ({",".join("?" * len(statuses))})""")
    params = list(statuses)
    if since:
        sql += " AND first_seen >= ?"
        params.append(since)
    return db.execute(sql + " ORDER BY first_seen DESC, id", params).fetchall()


def extract_one(db, row, timeout=DEFAULT_TIMEOUT, memory=DEFAULT_MEMORY):
    """Extract one attachment. Returns what happened: done, skipped, failed, later (another extractor), or missing."""
    if row["kind"] in ("image", "archive"):
        reason = "image: text in pictures needs OCR" if row["kind"] == "image" else "archive: not unpacked"
        mark(db, row["id"], "skipped", reason)
        return "skipped"
    filenames, messages = sources(db, row["id"])
    suffix = next((Path(f).suffix.lower() for f in filenames if Path(f).suffix), "")
    fmt = format_of(row["content_type"], suffix)
    if fmt is None:
        return "later"
    try:
        data = kaymail.attachment_bytes(db, row["id"])
    except ValueError:
        return "missing"  # the original isn't on this machine; try again after r2.sh pull --raw
    extracted_at = now_iso()
    try:
        text, pages = convert_isolated(fmt, data, timeout, memory)
    except ExtractError as err:
        mark(db, row["id"], "failed", str(err), extracted_at=extracted_at)
        return "failed"
    if not text.strip():
        mark(db, row["id"], "skipped", "no text", extracted_at=extracted_at)
        return "skipped"
    write_private(kaymail.extracted_path(row["sha256"]), frontmatter(row, filenames, messages, pages, extracted_at) + text + "\n")
    db.execute("DELETE FROM attachments_fts WHERE rowid=?", (row["id"],))
    db.execute("INSERT INTO attachments_fts (rowid, filename, content) VALUES (?,?,?)",
               (row["id"], " ".join(filenames), text))
    mark(db, row["id"], "done", None, pages, len(text), extracted_at)
    return "done"


def run(db, limit=None, since=None, retry_failed=False, timeout=DEFAULT_TIMEOUT, memory=DEFAULT_MEMORY, progress=None):
    """Extract what's pending. Resumable: each attachment is committed as it's done. Returns counts."""
    counts = dict.fromkeys(("done", "skipped", "failed", "later", "missing"), 0)
    worked = 0
    for row in candidates(db, retry_failed, since):
        if limit is not None and worked >= limit:
            break
        outcome = extract_one(db, row, timeout, memory)
        counts[outcome] += 1
        if outcome in ("done", "skipped", "failed"):
            worked += 1
            db.commit()
            if progress and worked % 100 == 0:
                progress(f"  {worked} attachments")
    db.commit()
    return counts


def main(argv=None):
    parser = argparse.ArgumentParser(prog="extract", description=__doc__.split("\n")[0])
    parser.add_argument("--limit", type=int, help="extract at most this many attachments")
    parser.add_argument("--since", help="only attachments first seen on or after YYYY-MM-DD")
    parser.add_argument("--retry-failed", action="store_true", help="try the ones that failed before, too")
    parser.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT, help="seconds per attachment")
    parser.add_argument("--child", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if args.child:
        child_main()
        return
    db = kaymail.open_db()
    counts = run(db, args.limit, args.since, args.retry_failed, args.timeout,
                 progress=lambda line: print(line, file=sys.stderr))
    print(f"Extracted {counts['done']}, skipped {counts['skipped']}, failed {counts['failed']}. "
          f"Left for another extractor (PDF, old Office formats): {counts['later']}. "
          f"Original not on this machine: {counts['missing']}.")


if __name__ == "__main__":
    main()
