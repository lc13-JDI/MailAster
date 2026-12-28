"""Loopback-only scripted IMAPS/SMTP service for the MailAster protocol tests.

Each process owns two synthetic mailboxes in RAM. stdin is the test control
channel. SMTP DATA is delivered to the addressed inbox before the final reply,
so a lost reply and an actual delivery can be observed independently.
"""
import base64
import json
import re
import shlex
import socketserver
import ssl
import sys
import threading
from collections import defaultdict
from datetime import datetime, timezone
from email import policy
from email.header import Header
from email.message import EmailMessage
from email.parser import BytesParser
from email.utils import format_datetime, getaddresses

def localized_path(name):
    return "&" + base64.b64encode(name.encode("utf-16-be")).decode().rstrip("=").replace("/", ",") + "-"


DRAFTS = localized_path("草稿箱")
FOLDERS = {"INBOX": "", DRAFTS: r"\Drafts", "Sent": r"\Sent"}
USERS = {"sender@example.com", "receiver@example.com", "copy@example.com", "blind@example.com", "coordinator@example.com"}
CAPS = "IMAP4rev1 UIDPLUS NAMESPACE SPECIAL-USE"
PASS = "synthetic-fixture-only"
TLS = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
lock = threading.RLock()
mailboxes = defaultdict(list)
selected = defaultdict(set)
uidnext = defaultdict(lambda: 71)
deliveries = []
delivery_senders = []
faults = set()
race = threading.Barrier(2, timeout=8)


def append(user, folder, raw, flags=(), internal_date="18-Nov-2026 05:00:00 +0000"):
    with lock:
        key = (user, folder)
        uid = uidnext[key]
        uidnext[key] += 1
        mailboxes[key].append((uid, set(flags), raw, internal_date))
        if folder == DRAFTS and "delayed-draft-exists" in faults:
            return uid
        for session in list(selected[key]):
            try:
                session.line(f"* {len(mailboxes[key])} EXISTS")
            except OSError:
                selected[key].discard(session)
        return uid


def seed_invoices():
    # November starts on the previous UTC day. September is outside the task.
    dates = ["2026-11-01T00:30:00+08:00", "2026-11-18T13:00:00+08:00",
             "2026-11-25T13:00:00+08:00", "2026-10-18T13:00:00+08:00",
             "2026-09-30T23:30:00+08:00"]
    for index, value in enumerate(dates):
        received = datetime.fromisoformat(value)
        msg = EmailMessage(policy=policy.SMTP)
        msg["From"] = "billing@example.com"
        msg["To"] = "receiver@example.com"
        msg["Subject"] = f"隔离发票 {index + 1}"
        msg["Date"] = format_datetime(received)
        msg["Message-ID"] = f"<invoice-{index}@example.com>"
        if index == 2:
            msg.set_content("领取链接 https://example.com/receipt")
        else:
            msg.set_content("合成单据")
            msg.add_attachment(f"synthetic document {index}".encode(), maintype="application",
                               subtype="octet-stream", filename="发票.txt")
        internal_date = received.astimezone(timezone.utc).strftime("%d-%b-%Y %H:%M:%S %z")
        append("receiver@example.com", "INBOX", msg.as_bytes(), internal_date=internal_date)


def seed_thread(multiple_reply_addresses=False):
    msg = EmailMessage(policy=policy.SMTP)
    msg["From"] = "assistant@example.com"
    msg["Reply-To"] = ('"Zhou, Lin" <receiver@example.com>, coordinator@example.com'
                       if multiple_reply_addresses else "receiver@example.com")
    msg["To"] = "sender@example.com, alternate@example.com"
    msg["Cc"] = "copy@example.com"
    msg["Subject"] = "隔离回复验收"
    msg["Message-ID"] = "<original@example.com>"
    msg["References"] = "<ancestor@example.com>"
    msg.set_content("original thread")
    append("sender@example.com", "INBOX", msg.as_bytes())


def seed_attachment_size():
    msg = EmailMessage(policy=policy.SMTP)
    msg["Subject"] = "synthetic attachment size"
    msg["From"] = "sender@example.com"
    msg["To"] = "receiver@example.com"
    msg.set_content("fixture")
    msg.add_attachment(("票" * 19).encode(), maintype="text", subtype="plain", filename="small.txt")
    append("receiver@example.com", "INBOX", msg.as_bytes())


def quote(value):
    if value is None:
        return "NIL"
    value = str(value).replace("\r", "").replace("\n", "")
    if not value.isascii():
        value = Header(value, "utf-8").encode()
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def envelope(msg):
    def addresses(field):
        entries = []
        for name, address in getaddresses(msg.get_all(field, [])):
            local, _, domain = address.rpartition("@")
            if domain:
                entries.append(f"({quote(name or None)} NIL {quote(local)} {quote(domain)})")
        if field == "To" and not entries and "project-empty-to-as-owner" in faults:
            return addresses("From")
        return "(" + "".join(entries) + ")" if entries else "NIL"
    return "(" + " ".join([
        quote(msg.get("Date")), quote(msg.get("Subject")), addresses("From"),
        addresses("Sender"), addresses("Reply-To"), addresses("To"),
        addresses("Cc"), addresses("Bcc"), quote(msg.get("In-Reply-To")), quote(msg.get("Message-ID")),
    ]) + ")"


def structure(part):
    if part.is_multipart():
        return "(" + "".join(structure(p) for p in part.iter_parts()) + " " + quote(part.get_content_subtype()) + ")"
    pairs = (part.get_params() or [])[1:]
    params = "(" + " ".join(quote(k) + " " + quote(v) for k, v in pairs) + ")" if pairs else "NIL"
    filename = part.get_filename()
    disposition = f'({quote(part.get_content_disposition() or "attachment")} ("filename" {quote(filename)}))' if filename else "NIL"
    raw = part.as_bytes(policy=policy.SMTP).partition(b"\r\n\r\n")[2]
    fields = [quote(part.get_content_maintype()), quote(part.get_content_subtype()), params, quote(part.get("Content-ID")), "NIL",
              quote(part.get("Content-Transfer-Encoding", "7bit")), str(len(raw))]
    if part.get_content_maintype() == "text":
        fields.append(str(raw.count(b"\n")))
    return "(" + " ".join([*fields, "NIL", disposition, "NIL", "NIL"]) + ")"


def body_section(raw, msg, spec):
    if not spec:
        return raw
    if spec.startswith("HEADER.FIELDS"):
        names = spec.partition("(")[2].partition(")")[0].split()
        if "omit-projected-draft-root" in faults:
            names = [name for name in names if name != "X-MAILASTER-DRAFT-ROOT"]
        if "omit-sent-id-fields" in faults:
            names = [name for name in names if name not in ("MESSAGE-ID", "X-MAILASTER-DELIVERY-ID")]
        data = "".join(f"{k}: {v}\r\n" for k, v in msg.raw_items() if k.upper() in names).encode()
        return data if "truncate-sent-id-fields" in faults else data + b"\r\n"
    if spec == "HEADER":
        return raw.partition(b"\r\n\r\n")[0] + b"\r\n\r\n"
    if spec == "TEXT":
        return raw.partition(b"\r\n\r\n")[2]
    part = msg
    for n in spec.removesuffix(".MIME").split("."):
        if part.is_multipart():
            part = list(part.iter_parts())[int(n) - 1]
    head, _, body = part.as_bytes(policy=policy.SMTP).partition(b"\r\n\r\n")
    return head + b"\r\n\r\n" if spec.endswith(".MIME") else body


def fetch_fields(raw, uid, flags, fields, internal_date):
    msg = BytesParser(policy=policy.SMTP).parsebytes(raw)
    result = [f"UID {uid}".encode()]
    values = {"ENVELOPE": lambda: envelope(msg), "BODYSTRUCTURE": lambda: structure(msg),
              "FLAGS": lambda: "(" + " ".join(flags) + ")", "RFC822.SIZE": lambda: str(len(raw)),
              "INTERNALDATE": lambda: quote(internal_date)}
    for name, value in values.items():
        if name in fields:
            result.append((name + " " + value()).encode())
    for m in re.finditer(r"BODY(?:\.PEEK)?\[([^\]]*)\](?:<(\d+)\.(\d+)>)?", fields):
        spec, start, size = m.groups()
        data = body_section(raw, msg, spec)
        origin = ""
        if spec == "2" and start is not None and "range-extra-octet" in faults:
            data += b"X"
        if spec == "2" and "truncated-section" in faults:
            data = data[:-8]
        if start is not None:
            data = data[int(start):int(start) + int(size)]
            origin = f"<{start}>"
        result.append(f"BODY[{spec}]{origin} {{{len(data)}}}\r\n".encode() + data)
        if not m.group().startswith("BODY.PEEK"):
            flags.add(r"\Seen")
    return b" ".join(result)


def in_range(seq, ranges, last):
    for part in ranges.replace("*", str(last)).split(","):
        bounds = [int(n) for n in part.split(":")]
        if min(bounds) <= seq <= max(bounds):
            return True
    return False


class Wire(socketserver.StreamRequestHandler):
    def line(self, value):
        self.connection.sendall((value + "\r\n").encode())

    def tls(self):
        self.connection = TLS.wrap_socket(self.connection, server_side=True)
        self.rfile = self.connection.makefile("rb")

    def words(self):
        data = self.rfile.readline(8192)
        if not data:
            raise EOFError()
        return data.decode().rstrip("\r\n")

    def handle(self):
        try:
            self.run()
        except (EOFError, ConnectionError, ssl.SSLError):
            pass
        finally:
            with lock:
                for watching in selected.values():
                    watching.discard(self)


class Imap(Wire):
    def run(self):
        self.tls()
        self.line("* OK local IMAP fixture")
        user = folder = None
        while True:
            tag, command, *rest = self.words().split(" ", 2)
            args = rest[0] if rest else ""
            by_uid = command == "UID"
            if by_uid:
                command, _, args = args.partition(" ")
            boxes = mailboxes[user, folder]
            response = "OK done"
            folders = FOLDERS
            if "unmarked-folders" in faults:
                folders = {"INBOX": "", DRAFTS: "", localized_path("已发送"): ""}
                if "unselectable-sent" in faults:
                    folders[localized_path("已发送")] = r"\Noselect"
            if command == "CAPABILITY":
                self.line("* CAPABILITY " + (CAPS.replace(" SPECIAL-USE", "") if "unmarked-folders" in faults else CAPS))
            elif command == "LOGOUT":
                self.line("* BYE logout")
                self.line(tag + " OK logout")
                return
            elif command == "LOGIN":
                candidate, password = shlex.split(args)
                if candidate in USERS and password == PASS:
                    user = candidate
                else:
                    response = "NO invalid credentials"
            elif not user:
                response = "NO authentication required"
            elif command == "NAMESPACE":
                self.line('* NAMESPACE (("" "/")) NIL NIL')
            elif command in ("LIST", "LSUB"):
                pattern = shlex.split(args)[1]
                for path, role in folders.items():
                    if pattern in ["*", "%", path]:
                        self.line(f'* {command} ({role}) "/" {quote(path)}')
            elif command in ("SELECT", "EXAMINE"):
                selected[user, folder].discard(self)
                folder = shlex.split(args)[0]
                if folder not in folders or folders[folder] == r"\Noselect":
                    response = "NO folder not found"
                else:
                    selected[user, folder].add(self)
                    self.line(r"* FLAGS (\Seen \Draft \Deleted)")
                    self.line(f"* {len(mailboxes[user, folder])} EXISTS")
                    self.line("* OK [UIDVALIDITY 37] stable")
                    if folder != "Sent" or "omit-sent-uidnext" not in faults:
                        self.line(f"* OK [UIDNEXT {uidnext[user, folder]}] next")
                    response = "OK [READ-ONLY] done" if command == "EXAMINE" else "OK [READ-WRITE] done"
                    if command == "EXAMINE" and folder == "Sent":
                        if "untagged-sent-mode" in faults:
                            response = "OK done"
                        elif "wrong-sent-mode" in faults:
                            response = "OK [READ-WRITE] done"
            elif command == "APPEND":
                dest = shlex.split(args)[0]
                length = int(re.search(r"\{(\d+)\}$", args).group(1))
                self.line("+ append literal")
                raw = self.rfile.read(length)
                assert self.rfile.readline() == b"\r\n"
                if dest not in folders or (dest == "Sent" and "archive" in faults):
                    response = "NO append failed"
                else:
                    if dest == DRAFTS and "fudan-draft-crlfs" in faults:
                        raw = (b"X-QQ-IMAP: local\r\nX-QQ-MID: fixture\r\nX-QQ-SSF: fixture\r\n"
                               + raw + b"\r\n\r\n")
                    if dest == DRAFTS and "qq-personal-draft" in faults:
                        raw = b"X-QQ-MID: synthetic-storage-id\r\n" + raw
                    if dest == DRAFTS and "163-draft" in faults:
                        raw = (b"Received: from submit.example.com (submit.example.com [192.0.2.10])\r\n"
                               b"\tby store.example.com with ESMTP id fixture; Tue, 1 Dec 2026 08:00:00 +0000\r\n" + raw)
                    racing = "race-append" in faults and dest == DRAFTS and b"X-MailAster-Draft-Root:" in raw
                    if racing:
                        race.wait()
                    date_arg = re.search(r'"( ?\d{1,2}-[A-Za-z]{3}-\d{4} \d{2}:\d{2}:\d{2} [+-]\d{4})"', args)
                    internal_date = date_arg.group(1).strip() if date_arg else datetime.now(timezone.utc).strftime("%d-%b-%Y %H:%M:%S %z")
                    uid = append(user, dest, raw, re.findall(r"\\\w+", args), internal_date)
                    if dest == DRAFTS and "inject-draft-sibling" in faults and b"X-MailAster-Draft-Root:" in raw:
                        append(user, dest, raw, [r"\Draft"], internal_date)
                    if racing:
                        race.wait()
                    response = "OK appended" if "no-appenduid" in faults else f"OK [APPENDUID 37 {uid}] appended"
            elif command == "SEARCH":
                while re.search(r"\{(\d+)\}$", args):
                    marker = re.search(r"\{(\d+)\}$", args)
                    self.line("+ search literal")
                    value = self.rfile.read(int(marker.group(1))).decode()
                    args = args[:marker.start()] + shlex.quote(value) + self.words()
                tokens = shlex.split(args.replace("(", " ").replace(")", " "))
                criteria = [tok.upper() for tok in tokens]
                matched = []
                for index, (uid, flags, raw, _) in enumerate(list(boxes), 1):
                    msg = BytesParser(policy=policy.SMTP).parsebytes(raw)
                    if "HEADER" in criteria:
                        i = criteria.index("HEADER")
                        ok = tokens[i + 2].lower() in str(msg.get(tokens[i + 1], "")).lower()
                    elif "FROM" in criteria:
                        needle = tokens[criteria.index("FROM") + 1].lower()
                        ok = any(needle in str(msg.get(key, "")).lower() for key in ["From", "To", "Cc", "Bcc"])
                    elif "UNSEEN" in criteria:
                        ok = r"\Seen" not in flags
                    elif "SUBJECT" in criteria:
                        ok = tokens[criteria.index("SUBJECT") + 1].lower() in str(msg.get("Subject", "")).lower()
                    else:
                        ok = criteria == ["ALL"]
                    if "UID" in criteria and "OR" in criteria:
                        ok = ok or in_range(uid, tokens[criteria.index("UID") + 1], uidnext[user, folder] - 1)
                    if "broken-draft-search" in faults and "X-MAILASTER-DRAFT-ROOT" in criteria:
                        # The compound search returns only the original, while
                        # the separate header search also includes unmarked mail.
                        ok = in_range(uid, tokens[criteria.index("UID") + 1], uidnext[user, folder] - 1) if "OR" in criteria else True
                    if folder == "Sent" and "broken-sent-search" in faults and "HEADER" in criteria and "MESSAGE-ID" in criteria:
                        ok = not ok  # Both omissions and unrelated hits on the same server.
                    if "UNDELETED" in criteria and r"\Deleted" in flags:
                        ok = False
                    if ok:
                        matched.append(str(uid if by_uid else index))
                self.line("* SEARCH" + (" " + " ".join(matched) if matched else ""))
            elif command in ("FETCH", "STORE", "EXPUNGE"):
                ranges, _, fields = args.partition(" ")
                with lock:
                    rows = list(enumerate(boxes, 1))
                    last = rows[-1][1][0] if rows and by_uid else len(rows)
                    for seq, (uid, flags, raw, internal_date) in (reversed(rows) if command == "EXPUNGE" else rows):
                        if not in_range(uid if by_uid else seq, ranges, last):
                            continue
                        if command == "FETCH":
                            if ("split-fetch-flags" in faults and not by_uid and
                                    "BODY.PEEK[HEADER" in fields.upper() and "FLAGS" in fields.upper()):
                                # One logical message has two legal FETCH responses.
                                # Send a flags-only update, followed by the UID/header.
                                self.line(f"* {seq} FETCH (FLAGS ({' '.join(flags)}))")
                                payload = fetch_fields(raw, uid, flags, fields.upper().replace("FLAGS", ""), internal_date)
                                self.connection.sendall(f"* {seq} FETCH (".encode() + payload + b")\r\n")
                                continue
                            payload = fetch_fields(raw, uid, flags, fields.upper(), internal_date)
                            self.connection.sendall(f"* {seq} FETCH (".encode() + payload + b")\r\n")
                        elif command == "STORE":
                            if "cleanup" in faults:
                                response = "NO store failed"
                                break
                            changed_flags = set(re.findall(r"\\\w+", fields))
                            if fields.upper().startswith("-FLAGS"):
                                flags.difference_update(changed_flags)
                            elif fields.upper().startswith("+FLAGS"):
                                flags.update(changed_flags)
                            else:
                                flags.clear()
                                flags.update(changed_flags)
                            self.line(f"* {seq} FETCH (UID {uid} FLAGS ({' '.join(flags)}))")
                        elif r"\Deleted" in flags:
                            boxes.pop(seq - 1)
                            self.line(f"* {seq} EXPUNGE")
            elif command == "NOOP" and "notify-flags" in faults and boxes:
                uid, flags, _, _ = boxes[0]
                self.line(f"* 1 FETCH (UID {uid} FLAGS ({' '.join(flags)}))")
            elif command not in ("NOOP", "CHECK", "CLOSE", "UNSELECT"):
                response = "BAD unexpected command " + command
            self.line(tag + " " + response)


class Smtp(Wire):
    def run(self):
        encrypted = authenticated = False
        recipients = []
        sender = None
        self.line("220 localhost ESMTP fixture")
        while True:
            command, _, args = self.words().partition(" ")
            if command == "EHLO":
                self.line("250-localhost")
                self.line("250 AUTH PLAIN" if encrypted else "250 STARTTLS")
            elif command == "STARTTLS" and not encrypted:
                self.line("220 ready")
                self.tls()
                encrypted = True
            elif command == "QUIT":
                self.line("221 bye")
                return
            elif not encrypted:
                self.line("530 STARTTLS required")
            elif command == "AUTH":
                _, user, password = base64.b64decode(args.split()[-1]).decode().split("\x00")
                authenticated = user in USERS and password == PASS
                self.line("235 authenticated" if authenticated else "535 invalid login")
            elif not authenticated:
                self.line("530 AUTH required")
            elif command == "MAIL":
                sender = re.search(r"<([^>]*)>", args)[1]
                recipients = []
                self.line("250 sender ok" if sender in USERS else "553 sender denied")
            elif command == "RCPT":
                address = re.search(r"<([^>]*)>", args)[1]
                if address in USERS:
                    recipients.append(address)
                    self.line("250 recipient ok")
                else:
                    self.line("550 fixture has no such recipient")
            elif command == "DATA" and recipients:
                self.line("354 end with CRLF.CRLF")
                lines = []
                for raw_line in self.rfile:
                    if raw_line == b".\r\n":
                        break
                    lines.append(raw_line[1:] if raw_line.startswith(b"..") else raw_line)
                else:
                    return
                raw = b"".join(lines)
                with lock:
                    stored_at = datetime.now(timezone.utc).strftime("%d-%b-%Y %H:%M:%S %z")
                    if "auto-file-sent" in faults:
                        if "rewrite-sent-id" in faults:
                            server_id = f"Message-ID: <stored-{len(deliveries)}@example.com>".encode()
                            raw = re.sub(rb"(?im)^Message-ID:[^\r\n]+", server_id, raw, count=1)
                        if "drop-delivery-marker" in faults:
                            raw = re.sub(rb"(?im)^X-MailAster-Delivery-ID:[^\r\n]+\r\n", b"", raw, count=1)
                        append(sender, "Sent", raw, internal_date=stored_at)
                    for address in set(recipients):
                        append(address, "INBOX", raw, internal_date=stored_at)
                    deliveries.append(list(recipients))
                    delivery_senders.append(sender)
                if "lost-reply" in faults:
                    return
                self.line("250 2.0.0 accepted")
            else:
                self.line("500 unsupported command")


class Server(socketserver.ThreadingTCPServer):
    daemon_threads = True


if __name__ == "__main__":
    TLS.load_cert_chain(*sys.argv[1:3])
    servers = [Server(("127.0.0.1", 0), handler) for handler in (Imap, Smtp)]
    for server in servers:
        threading.Thread(target=server.serve_forever, daemon=True).start()
    print(json.dumps(dict(zip(["imap", "smtp"], [s.server_address[1] for s in servers]))), flush=True)
    for line in sys.stdin:
        request = json.loads(line)
        with lock:
            if "faults" in request:
                faults = set(request["faults"])
            if request.get("seed") == "invoices":
                seed_invoices()
            if request.get("seed") == "attachment-size":
                seed_attachment_size()
            if request.get("seed") == "qq-archive-account":
                USERS.add("mailaster-protocol-fixture@qq.com")
            if request.get("seed") == "related":
                msg = EmailMessage(policy=policy.SMTP)
                msg["From"] = "office@example.com"
                msg["To"] = "sender@example.com"
                msg["Subject"] = "行程图"
                msg.set_content("plain version")
                msg.add_alternative('<p>入口</p><img src="cid:guide@example.com">'
                                    '<img src="https://example.com/track"><p>出口</p>'
                                    '<a href="https://example.com/info">说明<span hidden>SECRET</span></a>',
                                    subtype="html")
                msg.get_payload()[1].add_related(b"inline-fixture", maintype="image", subtype="png",
                    cid="<guide@example.com>", filename="路线.png", disposition="inline")
                append("sender@example.com", "INBOX", msg.as_bytes())
            if request.get("seed") == "class":
                USERS.update(f"person{i}@example.com" for i in range(100))
                msg = EmailMessage(policy=policy.SMTP)
                msg["From"] = "office@example.com"
                msg["To"] = "sender@example.com, class@example.com"
                msg["Subject"] = "课程安排"
                msg.set_content("通知正文")
                msg.add_attachment(b"fixture-only", maintype="text", subtype="plain", filename="通知.txt")
                append("sender@example.com", "INBOX", msg.as_bytes())
            if request.get("class_report"):
                copies = []
                for i in range(100):
                    address = f"person{i}@example.com"
                    for _, _, raw, _ in mailboxes[address, "INBOX"]:
                        msg = BytesParser(policy=policy.SMTP).parsebytes(raw)
                        copies.append([address, str(msg["To"]), msg.get("Cc"), msg.get("Bcc"),
                            msg.get_body().get_content(), [p.get_payload(decode=True).decode() for p in msg.iter_attachments()]])
                print(json.dumps(copies), flush=True)
                continue
            if request.get("seed") in ("thread", "thread_multi_reply"):
                seed_thread(request["seed"] == "thread_multi_reply")
            inbox = mailboxes["receiver@example.com", "INBOX"]
            received = []
            for _, flags, raw, _ in inbox:
                msg = BytesParser(policy=policy.SMTP).parsebytes(raw)
                received.append({"subject": str(msg["Subject"]), "bcc": msg.get_all("Bcc", []),
                                 "to": msg.get("To"), "cc": msg.get("Cc"), "reply": msg.get("In-Reply-To"),
                                 "references": msg.get("References"), "unread": r"\Seen" not in flags})
                if request.get("reply_report"):
                    received[-1].update(body=msg.get_body().get_content(),
                                        cids=[p.get("Content-ID") for p in msg.iter_attachments()],
                                        files=[p.get_payload(decode=True).decode() for p in msg.iter_attachments()])
            if request.get("reply_report"):
                print(json.dumps(received), flush=True)
                continue
            print(json.dumps({"deliveries": deliveries, "deliverySenders": delivery_senders, "received": received}), flush=True)
