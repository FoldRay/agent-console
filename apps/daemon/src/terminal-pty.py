"""Bridge pipes to a real controlling Unix PTY; tmux owns the long-lived CLI."""
from contextlib import contextmanager
import fcntl
import json
import os
import pty
import re
import errno
import select
import shutil
import signal
import sqlite3
import struct
import subprocess
import sys
import termios
import time

socket_name, config, mode, *args = sys.argv[1:]
directory = os.path.dirname(config)
tmux = shutil.which("tmux")
if not tmux and sys.platform == "darwin":
    tmux = shutil.which("tmux", path="/opt/homebrew/bin:/usr/local/bin")
base = [tmux, "-L", socket_name, "-f", config]
env = dict(os.environ, TERM="xterm-256color")
env.pop("TMUX", None)
env.pop("TMUX_PANE", None)


def command(args):
    return subprocess.run(base + args, env=env, stdin=subprocess.DEVNULL,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def run(args):
    return command(args).returncode


def server_absent(result):
    return any(message in result.stderr for message in
               (b"no server running", b"No such file or directory", b"Connection refused"))


def now():
    return int(time.time() * 1000)


@contextmanager
def locked():
    with open(os.path.join(directory, "terminal.lock"), "a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        yield


@contextmanager
def history_db():
    path = os.path.join(directory, "terminal-history.sqlite")
    os.close(os.open(path, os.O_RDWR | os.O_CREAT, 0o600))
    db = sqlite3.connect(path)
    db.row_factory = sqlite3.Row
    try:
        db.executescript("""
            CREATE TABLE IF NOT EXISTS active(
                target TEXT, id TEXT, number INTEGER, startedAt INTEGER, pending TEXT, PRIMARY KEY(target,id));
            CREATE TABLE IF NOT EXISTS history(
                seq INTEGER PRIMARY KEY, target TEXT, id TEXT, number INTEGER, startedAt INTEGER,
                endedAt INTEGER, text TEXT, UNIQUE(target,id));
            CREATE INDEX IF NOT EXISTS history_page ON history(target,endedAt DESC,seq DESC);
            CREATE TABLE IF NOT EXISTS pending_image_cleanup(target TEXT, id TEXT, PRIMARY KEY(target,id));
            CREATE TABLE IF NOT EXISTS terminal_topics(
                target TEXT, id TEXT, title TEXT, summary TEXT, PRIMARY KEY(target,id));
        """)
        yield db
        db.commit()
    finally:
        db.close()


def redact(text):
    text = re.sub(r"-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)", "[REDACTED]", text)
    text = re.sub(r"(?i)\b(Bearer\s+)[\w./+=-]+", r"\1[REDACTED]", text)
    text = re.sub(r"""(?im)((?<![\w-])["']?[\w-]*(?:api[_-]?key|(?:auth|access|refresh)[_-]?token|password|passwd|secret|authorization)["']?\s*[:=]\s*)(?:Bearer\s+)?("[^"\n]*"|'[^'\n]*'|[^\s,;]+)""",
                  r"\1[REDACTED]", text)
    text = re.sub(r"\b(?:sk-[\w-]{12,}|gh[pousr]_\w{12,}|github_pat_\w+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b", "[REDACTED]", text)
    return re.sub(r"(https?://)[^\s/@]+:[^\s/@]+@", r"\1[REDACTED]@", text)


def capture(pane, scrollback=300):
    result = command(["capture-pane", "-p", "-J", "-S", "-" + str(scrollback), "-t", pane])
    if result.returncode:
        return None
    text = redact(result.stdout.rstrip().decode("utf-8", "replace"))
    return text.encode("utf-8")[-32768:].decode("utf-8", "ignore")


def excerpt(text, limit):
    text = re.sub(r"[\s\x00-\x1f\x7f-\x9f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069\ufeff]+", " ", text or "").strip()
    if not text:
        return None
    return text[:limit-1] + "…" if len(text) > limit else text


def request_excerpt(screen):
    # Both CLIs draw a prompt glyph in the composer too. A submitted turn is
    # followed by the corresponding reply at the left margin of the transcript.
    lines = (screen or "").splitlines()
    for i in range(len(lines)-1, -1, -1):
        match = re.match(r"^([❯›])\s+([^\s/!].*)", lines[i])
        if not match:
            continue
        reply = "⏺ " if match[1] == "❯" else "• "
        j = i + 1
        while j < len(lines) and (not lines[j].strip() or lines[j].startswith("  ")):
            j += 1
        if j < len(lines) and lines[j].startswith(reply):
            summary = excerpt(redact(match[2]), 140)
            if summary:
                return summary
    return None


def pane_title(pane):
    # Keep arbitrary OSC title text out of the structured list-panes records.
    fmt = "#{?#{==:#{pane_title},#{b:pane_current_path}},,#{pane_title}}"
    result = command(["display-message", "-p", "-t", pane, fmt])
    if result.returncode:
        return None
    title = excerpt(redact(result.stdout.decode("utf-8", "replace")), 100)
    host = os.uname().nodename.casefold()
    if (not title or title.casefold().strip("✳✶✻✽✢✦·•* ") in
            ("", host, host.split(".")[0], "claude", "claude code", "codex", "codex cli") or
            title.startswith(("/", "~/"))):
        return None
    return title


def update_topic(db, target_id, instance, pane, screen):
    title = pane_title(pane)
    summary = request_excerpt(screen)
    previous = db.execute("SELECT title,summary FROM terminal_topics WHERE target=? AND id=?",
                          (target_id, instance)).fetchone()
    if previous and not summary:
        summary = excerpt(previous["summary"], 140)
    if (title or summary or previous) and (not previous or tuple(previous) != (title, summary)):
        db.execute("INSERT OR REPLACE INTO terminal_topics VALUES (?,?,?,?)",
                   (target_id, instance, title, summary))
    return {key: value for key, value in (("title", title), ("summary", summary)) if value}


def clean_archived_images(db, target_id, instance):
    try:
        shutil.rmtree(os.path.join(directory, "terminal-images", target_id + "-" + instance))
    except FileNotFoundError:
        pass
    except OSError:
        return  # Keep the cleanup record for the next catalog pass.
    db.execute("DELETE FROM pending_image_cleanup WHERE target=? AND id=?", (target_id, instance))


def archive(db, target_id, instance, text, ended):
    db.execute("""INSERT OR IGNORE INTO history(target,id,number,startedAt,endedAt,text)
                  SELECT target,id,number,startedAt,?,COALESCE(?,pending) FROM active WHERE target=? AND id=?""",
               (ended, text, target_id, instance))
    db.execute("DELETE FROM active WHERE target=? AND id=?", (target_id, instance))
    db.execute("INSERT OR IGNORE INTO pending_image_cleanup VALUES (?,?)", (target_id, instance))
    db.commit()
    clean_archived_images(db, target_id, instance)


def track(db, target_id, instance, number, started):
    saved = db.execute("SELECT number FROM active WHERE target=? AND id=?", (target_id, instance)).fetchone()
    if saved:
        return saved["number"]
    # A fresh tmux server starts numbering at zero again. Keep public labels unique
    # within the authorized workspace, including its archived instances.
    numbers = "SELECT number FROM active WHERE target=? UNION ALL SELECT number FROM history WHERE target=?"
    if db.execute("SELECT 1 FROM (" + numbers + ") WHERE number=? LIMIT 1",
                  (target_id, target_id, number)).fetchone():
        number = db.execute("SELECT MAX(number)+1 FROM (" + numbers + ")", (target_id, target_id)).fetchone()[0]
    db.execute("INSERT INTO active(target,id,number,startedAt) VALUES (?,?,?,?)", (target_id, instance, number, started))
    return number


def catalog(db, targets, last_sample):
    for row in db.execute("SELECT target,id FROM pending_image_cleanup").fetchall():
        clean_archived_images(db, row["target"], row["id"])
    items = {t: {"instances": [], "historyCount": 0} for t in targets}
    if tmux:
        listing = command(["list-panes", "-a", "-F",
                           "#{session_name} #{session_id} #{session_created} #{pane_id} #{pane_dead} #{pane_dead_time} #{remain-on-exit} #{window_activity}"])
        if listing.returncode and not server_absent(listing):
            raise RuntimeError("terminal_inventory_unavailable")
        seen = set()
        for line in listing.stdout.decode().splitlines():
            match = re.fullmatch(r"([a-f0-9]{64})-([a-f0-9]{32}) \$(\d+) (\d+) (%\d+) ([01]) (\d*) (\S*) (\d*)", line)
            if not match:
                if any(line.startswith(t + "-") for t in items):
                    raise RuntimeError("terminal_inventory_unavailable")
                continue
            if match[1] not in items:
                continue
            target_id, instance, ordinal, started, pane, dead, ended, remain, activity = match.groups()
            seen.add((target_id, instance))
            number = int(ordinal) + 1
            if db.execute("SELECT 1 FROM history WHERE target=? AND id=?", (target_id, instance)).fetchone():
                if dead == "1":
                    run(["kill-session", "-t", "=" + target_id + "-" + instance])
                continue
            number = track(db, target_id, instance, number, int(started)*1000)
            if dead == "1":
                text = capture(pane)
                if text is None:
                    continue  # Keep the dead pane for the next collection attempt.
                update_topic(db, target_id, instance, pane, text)
                archive(db, target_id, instance, text, int(ended)*1000 if ended else now())
                run(["kill-session", "-t", "=" + target_id + "-" + instance])
            else:
                if remain not in ("on", "1"):
                    run(["set-option", "-p", "-t", pane, "remain-on-exit", "on"])
                # A quiet pane keeps the last confirmed request. On first discovery,
                # reconnect, or output in the same second as a sample, read its screen.
                changed = not activity or max(int(activity), int(started)) >= last_sample
                topic = update_topic(db, target_id, instance, pane, capture(pane, 80) if changed else None)
                items[target_id]["instances"].append({"id": instance, "number": number, **topic})
        for row in db.execute("SELECT target,id FROM active").fetchall():
            if row["target"] in items and tuple(row) not in seen:
                archive(db, row["target"], row["id"], None, now())
    for row in db.execute("SELECT target,COUNT(*) AS count FROM history GROUP BY target"):
        if row["target"] in items:
            items[row["target"]]["historyCount"] = row["count"]
    for item in items.values():
        item["instances"].sort(key=lambda i: i["number"])
    return items


def read_history(db, target_id, instance, before):
    if instance:
        row = db.execute("SELECT text FROM history WHERE target=? AND id=?", (target_id, instance)).fetchone()
        return {"text": row["text"]} if row else None
    cursor = ""
    params = [target_id]
    if before:
        cursor = " AND (endedAt,seq)<(SELECT endedAt,seq FROM history WHERE target=? AND seq=?)"
        params.extend([target_id, int(before)])
    # Normalize legacy cached topics using the same rules as live panes. SQLite only
    # reads the saved screen for the fallback when the cached summary is unusable.
    db.create_function("topic_excerpt", 2, excerpt)
    db.create_function("request_excerpt", 1, request_excerpt)
    rows = db.execute("SELECT seq,id,number,startedAt,endedAt,topic_excerpt(title,100) AS title,"
                      "COALESCE(topic_excerpt(summary,140),request_excerpt(text)) AS summary "
                      "FROM history LEFT JOIN terminal_topics USING(target,id) WHERE target=?" + cursor +
                      " ORDER BY endedAt DESC,seq DESC LIMIT 26", params).fetchall()
    items = [{key: row[key] for key in row.keys() if row[key] is not None} for row in rows[:25]]
    return {"items": items, "next": rows[24]["seq"] if len(rows)>25 else None}


if mode == "catalog":
    targets = json.load(sys.stdin)
    with locked(), history_db() as db:
        print(json.dumps(catalog(db, targets, int(args[0]) if args else 0)))
    sys.exit(0)
if mode == "history":
    with history_db() as db:
        print(json.dumps(read_history(db, *args), ensure_ascii=False))
    sys.exit(0)
if not tmux:
    sys.exit(2)

session, expected, cwd, *agent = args
prefix = session + "-"
current = prefix + expected
target = "=" + current
detach_on_exit = "detach-client -s " + target


def pane_ended():
    result = command(["display-message", "-p", "-t", target + ":", "#{pane_dead}"])
    if not result.returncode:
        state = result.stdout.strip()
        if state in (b"", b"1"):  # Removed session or a retained dead pane.
            return True
        if state == b"0":
            return False
    elif server_absent(result):
        return True
    sys.exit(5)  # Lost contact with tmux, so the browser may reattach.


with locked(), history_db() as db:
    names = command(["list-sessions", "-F", "#{session_name}"]).stdout.decode().splitlines()
    if mode == "create":
        if current in names:
            sys.exit(4)
        if sum(name.startswith(prefix) for name in names) >= 32:
            sys.exit(6)
        # A persistent tmux server may have started with a different Codex configuration.
        codex_home = ["CODEX_HOME=" + env["CODEX_HOME"]] if "CODEX_HOME" in env else ["-u", "CODEX_HOME"]
        created = command(["new-session", "-d", "-P", "-F", "#{session_id} #{session_created}",
                           "-s", current, "-c", cwd, "--", "/usr/bin/env", *codex_home, *agent,
                           ";", "set-option", "-p", "-t", target + ":", "remain-on-exit", "on"])
        if created.returncode:
            sys.exit(4)
        ordinal, started = created.stdout.decode().strip().split()
        track(db, session, expected, int(ordinal[1:])+1, int(started)*1000)
    elif current not in names:
        sys.exit(3)
    # Keep the final screen for archiving, but release its interactive client on exit.
    hook_status = run(["set-hook", "-t", target + ":", "pane-died", detach_on_exit])
    if pane_ended():
        sys.exit(3)
    if hook_status:
        sys.exit(4)

pid, master = pty.fork()
if pid == 0:
    # Also catch a pane that died between the liveness check and attachment.
    os.execve(tmux, base + ["attach-session", "-t", target, ";", "if-shell", "-F",
                            "-t", target + ":", "#{pane_dead}", detach_on_exit], env)


def apply_control(frame):
    if frame["type"] == "end":
        with locked(), history_db() as db:
            screen = capture(target + ":")
            update_topic(db, session, expected, target + ":", screen)
            db.execute("UPDATE active SET pending=? WHERE target=? AND id=?", (screen, session, expected))
            db.commit()
            if run(["kill-session", "-t", target]) == 0:
                archive(db, session, expected, None, now())
        return False
    size = struct.pack("HHHH", frame["rows"], frame["cols"], 0, 0)
    fcntl.ioctl(master, termios.TIOCSWINSZ, size)
    return True


def relay():
    os.write(4, expected.encode("ascii"))
    os.close(4)
    for fd in (master, 0, 1, 3):
        os.set_blocking(fd, False)
    pending = {master: bytearray(), 1: bytearray()}
    controls = b""
    eof = False
    while not eof or pending[1]:
        readers = [3]
        if not eof and len(pending[1]) < 65536:
            readers.append(master)
        if not eof and len(pending[master]) < 65536:
            readers.append(0)
        writers = [fd for fd, buf in pending.items() if buf]
        readable, writable, _ = select.select(readers, writers, [])
        for fd in readable:
            try:
                data = os.read(fd, 16384)
            except BlockingIOError:
                continue
            except OSError as error:
                if fd != master or error.errno != errno.EIO:
                    raise
                data = b""
            if not data:
                if fd != master:
                    return
                eof = True
                pending[master].clear()
            elif fd == 3:
                controls += data
                while b"\n" in controls:
                    line, controls = controls.split(b"\n", 1)
                    if not apply_control(json.loads(line)):
                        return
            else:
                pending[1 if fd == master else master].extend(data)
        for fd in writable:
            if pending[fd]:
                try:
                    written = os.write(fd, pending[fd])
                except BlockingIOError:
                    continue
                del pending[fd][:written]


try:
    relay()
except OSError as error:
    if error.errno not in (errno.EIO, errno.EPIPE):
        raise
finally:
    os.close(master)
    try:
        os.kill(pid, signal.SIGHUP)
    except ProcessLookupError:
        pass
    os.waitpid(pid, 0)
sys.exit(0 if pane_ended() else 5)
