#!/usr/bin/env python3
"""Progress bar for `docker compose build --progress=plain`.

Reads the build log on stdin and draws, on one line:
  * apt download: bar, bytes, speed (moving average) and ETA, from the "Need to get" total and
    the size of each "Get:" line;
  * apt install: bar over the "Setting up" lines;
  * any other step: its name and elapsed time.
Speed is a moving average over BuildKit's own timestamps ("#7 117.5 ..."), so it does not
depend on how fast lines reach this script. apt prints "Get:" when a download starts, not when
it ends, so the live bytes and speed are approximate; the final line uses the figures apt
itself reports ("Fetched ... (X MB/s)"). The raw log is copied to --log.
"""

import argparse
import collections
import re
import shutil
import sys
import threading
import time

UNITS = {"B": 1, "kB": 1e3, "MB": 1e6, "GB": 1e9}
LINE = re.compile(r"^#(\d+) (\d+(?:\.\d+)?) (.*)$")
STEP = re.compile(r"^#(\d+) \[(.*?)\] (.*)$")
NEED = re.compile(r"Need to get ([\d.,]+) ?(B|kB|MB|GB)(?:/[\d.,]+ ?(?:B|kB|MB|GB))? of archives")
GET = re.compile(r"^Get:\d+ \S+ .*\[([\d.,]+) ?(B|kB|MB|GB)\]\s*$")
COUNTS = re.compile(r"(\d+) upgraded, (\d+) newly installed")
FETCHED = re.compile(r"^Fetched .* in (?:(\d+)min )?(?:(\d+)s)? \(([\d.,]+) (B|kB|MB|GB)/s\)")
SETUP = re.compile(r"^Setting up ")
WINDOW = 90.0  # seconds of log time used for the moving-average speed (apt logs "Get:" at the start of each download, so short windows jump)


def to_bytes(number, unit):
    return float(number.replace(",", "")) * UNITS[unit]


def human(n):
    for unit, size in (("GB", 1e9), ("MB", 1e6), ("kB", 1e3)):
        if n >= size:
            return f"{n / size:.1f} {unit}"
    return f"{int(n)} B"


def clock(seconds):
    seconds = int(max(0, seconds))
    return f"{seconds // 60:02d}:{seconds % 60:02d}"


class Progress:
    def __init__(self, stream, tty, unicode_ok):
        self.out = stream
        self.tty = tty
        self.fill, self.empty = ("█", "░") if unicode_ok else ("#", "-")
        self.lock = threading.Lock()
        self.steps = {}
        self.step_id = None
        self.step_started = time.monotonic()
        self.phase = "idle"  # idle | download | install
        self.total = 0.0
        self.fetched = 0.0
        self.t0 = 0.0
        self.first_get = None  # log time of the first "Get:" after "Need to get"
        self.last_ts = 0.0
        self.samples = collections.deque()
        self.speed = 0.0
        self.pkgs_total = 0
        self.pkgs_done = 0
        self.last_decile = {"download": -1, "install": -1, "step": None}
        self.summary = []

    # -- parsing ---------------------------------------------------------------------------------
    def feed(self, raw):
        line = raw.rstrip("\n")
        with self.lock:
            m = STEP.match(line)
            if m and not LINE.match(line):
                self.steps[m.group(1)] = f"[{m.group(2)}] {m.group(3)}"
            m = LINE.match(line)
            if not m:
                return
            step, ts, text = m.group(1), float(m.group(2)), m.group(3)
            self.last_ts = ts
            if step != self.step_id:
                self.step_id = step
                self.step_started = time.monotonic()
                self.phase = "idle"
            c = COUNTS.search(text)
            if c:
                self.pkgs_total = int(c.group(1)) + int(c.group(2))
            n = NEED.search(text)
            if n:
                self.phase, self.total, self.fetched, self.t0 = "download", to_bytes(*n.groups()), 0.0, ts
                self.first_get = None
                self.samples.clear()
                self.samples.append((ts, 0.0))
                return
            if self.phase == "download":
                g = GET.match(text)
                if g:
                    if self.first_get is None:
                        self.first_get = ts
                    self.fetched += to_bytes(*g.groups())
                    self.samples.append((ts, self.fetched))
                    while len(self.samples) > 2 and ts - self.samples[0][0] > WINDOW:
                        self.samples.popleft()
                    first = self.samples[0]
                    if ts > first[0]:
                        self.speed = (self.fetched - first[1]) / (ts - first[0])
                else:
                    f = FETCHED.match(text)
                    if f:
                        minutes, seconds, rate, unit = f.groups()
                        elapsed = int(minutes or 0) * 60 + int(seconds or 0)
                        self.fetched = self.total
                        self.summary.append(
                            f"download: {human(self.total)} in {clock(elapsed)} "
                            f"(apt reports {rate} {unit}/s)"
                        )
                        self.phase = "install"
                        self.pkgs_done = 0
            elif self.phase == "install" and SETUP.match(text):
                self.pkgs_done += 1

    # -- rendering -------------------------------------------------------------------------------
    def bar(self, fraction, width):
        fraction = min(max(fraction, 0.0), 1.0)
        filled = int(round(fraction * width))
        return self.fill * filled + self.empty * (width - filled)

    def render(self):
        cols = shutil.get_terminal_size((100, 20)).columns
        if self.phase == "download" and self.total:
            frac = self.fetched / self.total
            # ETA uses the average since the first download, which does not collapse while one
            # large package is in flight (no "Get:" line arrives then); the speed shown is that average too.
            span = self.last_ts - self.first_get if self.first_get is not None else 0
            average = self.fetched / span if span > 0 else 0
            tail = f" {frac * 100:3.0f}%  {human(self.fetched)} / {human(self.total)}  {human(average)}/s"
            if average > 0:
                tail += f"  ETA {clock((self.total - self.fetched) / average)}"
            width = max(10, min(40, cols - len(tail) - 14))
            return f"Download [{self.bar(frac, width)}]{tail}", int(frac * 10), "download"
        if self.phase == "install" and self.pkgs_total:
            frac = self.pkgs_done / self.pkgs_total
            tail = f" {frac * 100:3.0f}%  {self.pkgs_done}/{self.pkgs_total} packages"
            width = max(10, min(40, cols - len(tail) - 14))
            return f"Install  [{self.bar(frac, width)}]{tail}", int(frac * 10), "install"
        name = self.steps.get(self.step_id, "")
        elapsed = clock(time.monotonic() - self.step_started)
        return f"Step {self.step_id or '-'} {elapsed}  {name}"[: cols - 1], None, "step"

    def draw(self, final=False):
        with self.lock:
            text, decile, kind = self.render()
            if self.tty:
                self.out.write("\r\033[K" + text)
                if final:
                    self.out.write("\n")
            elif kind == "step":
                if self.last_decile["step"] != self.step_id:
                    self.last_decile["step"] = self.step_id
                    self.out.write(text + "\n")
            elif decile != self.last_decile[kind]:
                self.last_decile[kind] = decile
                self.out.write(text + "\n")
            self.out.flush()


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--log", help="copy the raw build log to this file")
    parser.add_argument("--plain", action="store_true", help="no carriage returns: one line per 10%%")
    args = parser.parse_args()

    out = sys.stderr
    tty = out.isatty() and not args.plain
    unicode_ok = (getattr(out, "encoding", "") or "").lower().replace("-", "") == "utf8"
    progress = Progress(out, tty, unicode_ok)
    log = open(args.log, "w", encoding="utf-8") if args.log else None

    done = threading.Event()

    def ticker():
        while not done.wait(0.5):
            if tty:
                progress.draw()

    thread = threading.Thread(target=ticker, daemon=True)
    thread.start()
    try:
        for raw in sys.stdin:
            if log:
                log.write(raw)
            progress.feed(raw)
            progress.draw()
    finally:
        done.set()
        thread.join()
        if log:
            log.close()
    progress.draw(final=True)
    for line in progress.summary:
        print(line, file=out)


if __name__ == "__main__":
    main()
