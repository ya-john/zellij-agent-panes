#!/bin/sh
# Usage: viewer.sh <log-path> [linger-seconds] [parent-pid]
# The plugin rewrites the whole log each time. Line 1 is "::cc-base::N": the
# number of lines trimmed off the front. Position is an absolute line number.
log="$1"
linger="${2:-3}"
ppid_watch="$3"
[ -n "$4" ] && printf '\033]0;%s\007' "$4"
printed=0
idle=0
tick=0
snap="${TMPDIR:-/tmp}/cc-viewer.$$"
# The viewer removes its own log as it exits, so a log outlives neither its
# pane nor a Claude that crashed while the pane was open.
trap 'rm -f "$snap" "$log" "$log.tmp"' EXIT

stop() {
  printf '\n(%s, closing in %ss)\n' "$1" "$linger"
  sleep "$linger"
  exit 0
}

while :; do
  if [ -f "$log" ] && cp "$log" "$snap" 2>/dev/null; then
    first=$(head -n 1 "$snap")
    case "$first" in
      ::cc-base::*)
        offset=${first#::cc-base::}
        count=$(($(wc -l < "$snap") - 1))
        total=$((offset + count))
        if [ "$total" -lt "$printed" ]; then clear; printed=0; fi
        if [ "$total" -gt "$printed" ]; then
          idle=0
          start=$printed
          [ "$start" -lt "$offset" ] && start=$offset
          from=$((start - offset + 2))
          to=$((count + 1))
          if sed -n "${from},${to}p" "$snap" | grep -qx '::cc-done::'; then
            sed -n "${from},${to}p" "$snap" | sed '/^::cc-done::$/,$d'
            stop done
          fi
          sed -n "${from},${to}p" "$snap"
          printed=$total
        fi
        ;;
    esac
  fi
  tick=$((tick + 1))
  if [ -n "$ppid_watch" ] && [ $((tick % 10)) -eq 0 ] && ! kill -0 "$ppid_watch" 2>/dev/null; then
    stop "Claude exited"
  fi
  idle=$((idle + 1))
  [ "$idle" -gt 18000 ] && exit 0
  sleep 0.4
done
