#!/usr/bin/env bash
# Writes the rtk token savings of the run to the job summary and to RTK_DIR/gain.json, then removes rtk's databases:
# the recall database keeps raw command output.
set -euo pipefail

: "${RTK_DIR:?RTK_DIR is required}"
export RTK_TELEMETRY_DISABLED=1 RTK_DB_PATH="$RTK_DIR/history.db" RTK_RECALL_DB="$RTK_DIR/recall.db"
gain_file="$RTK_DIR/gain.json"
trap 'rm -f "$RTK_DIR"/history.db* "$RTK_DIR"/recall.db*' EXIT

# rtk gain --format json holds aggregate counts only (no command text or output).
if ! "$RTK_DIR/bin/rtk" gain --all --format json >"$gain_file" 2>/dev/null; then
  rm -f "$gain_file"
  echo '::warning::rtk gain failed; no savings report.'
  exit 0
fi

echo "gain-file=$gain_file" >> "$GITHUB_OUTPUT"
summary="${GITHUB_STEP_SUMMARY:-/dev/null}"
if ! command -v node >/dev/null 2>&1; then
  fence='```'
  printf '### rtk token savings\n\n%sjson\n%s\n%s\n' "$fence" "$(cat "$gain_file")" "$fence" >> "$summary"
  exit 0
fi
node - "$gain_file" "${GITHUB_JOB:-}" >> "$summary" <<'EOF'
const { readFileSync } = require('node:fs');
const [file, job] = process.argv.slice(2);
const gain = JSON.parse(readFileSync(file, 'utf8'));
const s = gain.summary ?? {};
const n = (value) => Number(value ?? 0);
console.log(`### rtk token savings${job ? ` (${job})` : ''}\n`);
console.log('| Commands | Input tokens | Output tokens | Saved tokens | Savings |');
console.log('|---:|---:|---:|---:|---:|');
console.log(`| ${n(s.total_commands)} | ${n(s.total_input)} | ${n(s.total_output)} | ${n(s.total_saved)} | ${n(s.avg_savings_pct).toFixed(1)}% |`);
console.log('\n<details><summary>rtk gain --all --format json</summary>\n\n```json');
console.log(JSON.stringify(gain, null, 2));
console.log('```\n\n</details>\n');
EOF
