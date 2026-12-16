#!/usr/bin/env bash
# Runs one Terraform root against the S3 backend: `plan` saves the plan to S3 (SSE-KMS) and writes the redactable
# text and counts for the comment; `check` verifies and shows the saved plan; `apply` applies the saved plan of the
# same commit; `unlock` force-unlocks a lock.
# The plan file and `terraform show -json` hold every value Terraform knows, so neither is ever written to the
# workspace, logs, or artifacts: the JSON is reduced to counts in a pipe and the plan file lives in RUNNER_TEMP
# only until it is uploaded or applied.
set -euo pipefail

: "${TF_RUN_MODE:?}" "${TF_RUN_ROOT_NAME:?}" "${TF_RUN_ROOT_DIR:?}" "${TF_RUN_STATE_BUCKET:?}" "${TF_RUN_STATE_KEY:?}"
: "${TF_RUN_STATE_REGION:?}" "${TF_RUN_SHA:?}" "${TF_RUN_OUT_DIR:?}"

mkdir -p "$TF_RUN_OUT_DIR"
text_file="$TF_RUN_OUT_DIR/output.txt"
summary_file="$TF_RUN_OUT_DIR/summary.json"
plan_file="$RUNNER_TEMP/terraform-${TF_RUN_ROOT_NAME}.tfplan"
: >"$text_file"

outcome=failure
plan_sha256=
finish() {
  rm -f "$plan_file"
  {
    echo "outcome=$outcome"
    echo "text-file=$text_file"
    echo "summary-file=$summary_file"
    echo "plan-sha256=$plan_sha256"
  } >>"$GITHUB_OUTPUT"
}
trap finish EXIT

if [[ ! "$TF_RUN_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "::error::Invalid sha: $TF_RUN_SHA"
  exit 1
fi

cd "$GITHUB_WORKSPACE/$TF_RUN_ROOT_DIR"

plan_object="s3://${TF_RUN_STATE_BUCKET}/${TF_RUN_PLANS_PREFIX:?}/${TF_RUN_ROOT_NAME}/pr-${TF_RUN_PR_NUMBER:?}/${TF_RUN_SHA}.tfplan"
sse_args=(--sse aws:kms)
if [ -n "${TF_RUN_KMS_KEY_ID:-}" ]; then
  sse_args+=(--sse-kms-key-id "$TF_RUN_KMS_KEY_ID")
fi

sha256() {
  if command -v sha256sum >/dev/null; then sha256sum "$1"; else shasum -a 256 "$1"; fi | cut -c1-64
}

# Runs a Terraform command: the job log gets Terraform's colors (as in a terminal), the comment text the same output
# without ANSI codes.
tf() {
  local raw status=0
  echo "\$ terraform $1" >>"$text_file"
  raw=$(mktemp "$RUNNER_TEMP/terraform-output.XXXXXX")
  terraform "$1" "${@:2}" 2>&1 | tee "$raw" >&2 || status=${PIPESTATUS[0]}
  sed -E $'s/\x1b\\[[0-9;]*[A-Za-z]//g' "$raw" >>"$text_file"
  rm -f "$raw"
  echo >>"$text_file"
  return "$status"
}

init_args=(
  -input=false
  "-backend-config=bucket=${TF_RUN_STATE_BUCKET}"
  "-backend-config=key=${TF_RUN_STATE_KEY}"
  "-backend-config=region=${TF_RUN_STATE_REGION}"
  "-backend-config=encrypt=true"
  "-backend-config=use_lockfile=true"
)
if [ -n "${TF_RUN_KMS_KEY_ID:-}" ]; then
  init_args+=("-backend-config=kms_key_id=${TF_RUN_KMS_KEY_ID}")
fi
tf init "${init_args[@]}"

var_args=()
if [ -n "${TF_RUN_VAR_FILES:-}" ]; then
  while IFS= read -r var_file; do
    [ -n "$var_file" ] && var_args+=("-var-file=$var_file")
  done < <(jq -r '.[]' <<<"$TF_RUN_VAR_FILES")
fi

case "$TF_RUN_MODE" in
  plan)
    fmt_status=0
    tf fmt -check -recursive || fmt_status=$?
    tf validate
    plan_status=0
    plan_start=$(wc -c <"$text_file" | tr -d ' ')
    tf plan -input=false -lock-timeout="${TF_RUN_LOCK_TIMEOUT:-5m}" -detailed-exitcode -out="$plan_file" ${var_args[@]+"${var_args[@]}"} || plan_status=$?
    if [ "$plan_status" -eq 1 ]; then
      exit 1
    fi
    # Hash first, then derive the counts and the comment from that same file (not from the plan's stdout): a file
    # swapped by code the plan ran either shows in the comment or fails the hash check at apply.
    plan_sha256=$(sha256 "$plan_file")
    terraform show -json "$plan_file" | jq '{
      add: [.resource_changes[]? | select(.change.actions == ["create"])] | length,
      change: [.resource_changes[]? | select(.change.actions == ["update"])] | length,
      destroy: [.resource_changes[]? | select(.change.actions == ["delete"])] | length,
      replace: [.resource_changes[]? | select((.change.actions | length) == 2)] | length,
      imports: [.resource_changes[]? | select(.change.importing != null)] | length,
      forget: [.resource_changes[]? | select(.change.actions == ["forget"])] | length,
      outputs: [(.output_changes // {}) | to_entries[] | select(.value.actions != ["no-op"])] | length
    }' >"$summary_file"
    head -c "$plan_start" "$text_file" >"$text_file.tmp" && mv "$text_file.tmp" "$text_file"
    tf show "$plan_file"
    aws s3 cp --only-show-errors "${sse_args[@]}" "$plan_file" "$plan_object"
    if [ "$fmt_status" -ne 0 ]; then
      echo "::error::terraform fmt found unformatted files; run terraform fmt -recursive."
      exit 1
    fi
    if [ "$plan_status" -eq 2 ]; then outcome=changes; else outcome=no-changes; fi
    ;;
  check | apply)
    # `check` (no environment, plan role) shows the saved plan before anyone approves the environment; `apply`
    # verifies the same hash again, because the file could change while the approval waits.
    if [[ ! "${TF_RUN_PLAN_SHA256:-}" =~ ^[0-9a-f]{32,64}$ ]]; then
      echo "No plan hash for ${TF_RUN_ROOT_NAME}; comment /plan ${TF_RUN_ROOT_NAME} again." | tee -a "$text_file"
      exit 1
    fi
    if ! aws s3 cp --only-show-errors "$plan_object" "$plan_file" 2>>"$text_file"; then
      echo "Could not download the saved plan of ${TF_RUN_ROOT_NAME} for ${TF_RUN_SHA} (error above): it is missing (comment /plan ${TF_RUN_ROOT_NAME}) or the role cannot read plans/." | tee -a "$text_file"
      exit 1
    fi
    actual_sha256=$(sha256 "$plan_file")
    if [[ "$actual_sha256" != "$TF_RUN_PLAN_SHA256"* ]]; then
      echo "The saved plan of ${TF_RUN_ROOT_NAME} is not the one that was planned and reviewed (hash mismatch); nothing was applied. Comment /plan ${TF_RUN_ROOT_NAME} again." | tee -a "$text_file"
      exit 1
    fi
    plan_sha256=$actual_sha256
    tf show "$plan_file"
    echo "Verified saved plan of \`${TF_RUN_ROOT_NAME}\`: sha256 \`${plan_sha256}\`" >>"$GITHUB_STEP_SUMMARY"
    if [ "$TF_RUN_MODE" = check ]; then
      outcome=success
      exit 0
    fi
    tf apply -input=false -lock-timeout="${TF_RUN_LOCK_TIMEOUT:-5m}" "$plan_file"
    aws s3 rm --only-show-errors "$plan_object"
    outcome=success
    ;;
  unlock)
    if [[ ! "${TF_RUN_LOCK_ID:-}" =~ ^[A-Za-z0-9-]{1,64}$ ]]; then
      echo "::error::Invalid lock id."
      exit 1
    fi
    tf force-unlock -force "$TF_RUN_LOCK_ID"
    outcome=success
    ;;
  *)
    echo "::error::Unknown mode: $TF_RUN_MODE"
    exit 1
    ;;
esac
