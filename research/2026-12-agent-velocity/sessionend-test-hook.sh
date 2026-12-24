#!/bin/bash
LOG="$(dirname "$0")/log.jsonl"
in=$(cat)
echo "{\"t\":$(date +%s),\"tag\":\"${HT_TAG:-?}\",\"in\":$in}" >> "$LOG"
( nohup sh -c "sleep 8; echo '{\"t\":'\$(date +%s)',\"tag\":\"${HT_TAG:-?}\",\"survived\":true}' >> '$LOG'" >/dev/null 2>&1 & )
exit 0
