#!/usr/bin/env bash
# Restores one approved batch and runs its deterministic publisher (no LLM). Modes:
#   approve  stamp the approval from the /aprove comment (review-batch.mjs approve); Facebook and YouTube publish
#            right away (native scheduling), Instagram, LinkedIn, X, Threads, and any platform in manual publishing
#            mode are only validated and recorded for the scheduled runs.
#   resume   restore the manifest from the issue marker and publish (manual run, optionally with --retry ids).
#   sweep    same as resume, for the scheduled runs. A platform whose profile sets `platforms.<p>.publishing: manual`
#            sends its due items to the Slack manual channel instead of calling the platform API.
#   confirm  restore the manifest and check that natively scheduled Facebook or YouTube items went live (no publisher).
# Writes manifest, before, log, publishing, and recorded to GITHUB_OUTPUT before publishing, so later steps can report.
set -euo pipefail

mode="${SOCIAL_MODE:?SOCIAL_MODE is required}"
issue="${SOCIAL_ISSUE:?SOCIAL_ISSUE is required}"
platform="${SOCIAL_PLATFORM:?SOCIAL_PLATFORM is required}"
skills="${SOCIAL_SKILLS_DIR:?SOCIAL_SKILLS_DIR is required}"
profile="${SOCIAL_PROFILE:-docs/ai/social-content.md}"
retry="${SOCIAL_RETRY:-}"
instagram_max="${SOCIAL_INSTAGRAM_MAX:-1}"
linkedin_max="${SOCIAL_LINKEDIN_MAX:-1}"
x_max="${SOCIAL_X_MAX:-1}"
threads_max="${SOCIAL_THREADS_MAX:-1}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${SOCIAL_WORK_DIR:-${RUNNER_TEMP:?RUNNER_TEMP is required}/social-batch}/${issue}"

case "$mode" in approve | resume | sweep | confirm) ;; *) echo "::error::Unknown mode '${mode}'."; exit 1 ;; esac
case "$platform" in
  facebook) platform_name=Facebook ;;
  instagram) platform_name=Instagram ;;
  youtube) platform_name=YouTube ;;
  linkedin) platform_name=LinkedIn ;;
  x) platform_name=X ;;
  threads) platform_name=Threads ;;
  *) echo "::error::Unknown platform '${platform}'."; exit 1 ;;
esac
if ! [[ "$issue" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::Invalid issue number '${issue}'."
  exit 1
fi
if [ -n "$retry" ] && ! [[ "$retry" =~ ^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$ ]]; then
  echo "::error::retry must be comma-separated item ids, got '${retry}'."
  exit 1
fi
if ! [[ "$instagram_max" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::instagram-max must be a positive integer, got '${instagram_max}'."
  exit 1
fi
if ! [[ "$linkedin_max" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::linkedin-max must be a positive integer, got '${linkedin_max}'."
  exit 1
fi
if ! [[ "$x_max" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::x-max must be a positive integer, got '${x_max}'."
  exit 1
fi
if ! [[ "$threads_max" =~ ^[1-9][0-9]*$ ]]; then
  echo "::error::threads-max must be a positive integer, got '${threads_max}'."
  exit 1
fi
if [ "$mode" = 'confirm' ] && [ "$platform" != 'facebook' ] && [ "$platform" != 'youtube' ]; then
  echo "::error::confirm checks natively scheduled Facebook and YouTube items only, not ${platform_name}."
  exit 1
fi
unscheduled=false
case "$platform" in instagram | linkedin | x | threads) unscheduled=true ;; esac

# Empty optional settings must not reach the publishers: `?? default` keeps an empty string (an empty media prefix, or
# a daily upload limit of 0).
for name in INSTAGRAM_MEDIA_PREFIX INSTAGRAM_USER_ID YOUTUBE_DAILY_UPLOAD_LIMIT FACEBOOK_GRAPH_VERSION R2_ENDPOINT R2_ACCOUNT_ID R2_REGION LINKEDIN_API_VERSION LINKEDIN_DAILY_CALLS; do
  if [ -z "${!name:-}" ]; then
    unset "$name"
  fi
done

manifest="$work/manifest.json"
before="$work/before.json"
log="$work/publisher.log"
rm -rf "$work"
mkdir -p "$work"
: > "$log"
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "manifest=$manifest"
    echo "before=$before"
    echo "log=$log"
  } >> "$GITHUB_OUTPUT"
fi

# `platforms.<platform>.publishing` of the profile (`api` by default, or `manual`), with the same parser as `pending`.
publishing=api
if [ -f "$profile" ]; then
  if ! publishing="$(node --input-type=module -e '
    const [lib, profile, platform] = process.argv.slice(1);
    const { profileConfig, publishingMode } = await import(lib);
    const { readFileSync } = await import("node:fs");
    console.log(publishingMode(profileConfig(readFileSync(profile, "utf8")), platform));
  ' "file://$here/social-content.mjs" "$profile" "$platform" 2> "$work/step.err")"; then
    cat "$work/step.err" >&2
    cat "$work/step.err" >> "$log"
    exit 1
  fi
fi
# An approval that only records the batch: no scheduling API, or manual publishing.
recorded=false
if [ "$mode" = 'approve' ] && { [ "$unscheduled" = 'true' ] || [ "$publishing" = 'manual' ]; }; then
  recorded=true
fi
if [ -n "${GITHUB_OUTPUT:-}" ]; then
  {
    echo "publishing=$publishing"
    echo "recorded=$recorded"
  } >> "$GITHUB_OUTPUT"
fi
if [ "$mode" = 'confirm' ] && [ "$publishing" = 'manual' ]; then
  echo "${platform_name} is in manual publishing mode; nothing was scheduled natively, so there is nothing to confirm."
  exit 0
fi

# Runs one restore step; on failure its error output (ai-skills messages, never tokens) also goes to the log, which
# the report quotes on the issue.
run_step() {
  local status=0
  "$@" 2> "$work/step.err" || status=$?
  cat "$work/step.err" >&2
  if [ "$status" -ne 0 ]; then
    cat "$work/step.err" >> "$log"
    exit "$status"
  fi
}

review="$skills/social-review/scripts/review-batch.mjs"
validator="$skills/social-review/scripts/social-manifest.mjs"
profile_args=()
if [ -f "$profile" ]; then
  profile_args=(--profile "$profile")
fi

if [ "$mode" = 'approve' ]; then
  comment_id="${SOCIAL_COMMENT_ID:?SOCIAL_COMMENT_ID is required}"
  if ! [[ "$comment_id" =~ ^[1-9][0-9]*$ ]]; then
    echo "::error::Invalid comment id '${comment_id}'."
    exit 1
  fi
  # The approval lands in a temporary file: a batch the scheduled runs publish is recorded only once it validates.
  run_step node "$review" approve --issue "$issue" --comment-id "$comment_id" --out "$work/approved.json" \
    ${profile_args[@]+"${profile_args[@]}"}
  if [ "$recorded" = 'true' ]; then
    run_step node "$validator" validate "$work/approved.json" --for-publish --no-files
    mv "$work/approved.json" "$manifest"
    cp "$manifest" "$before"
    if [ "$publishing" = 'manual' ]; then
      if [ -z "${SLACK_BOT_TOKEN:-}" ] || [ -z "${SOCIAL_SLACK_MANUAL_CHANNEL:-}" ]; then
        echo "::warning::${platform_name} is in manual publishing mode but SLACK_BOT_TOKEN or slack-manual-channel is missing; the scheduled runs cannot hand the items over until both are set."
      fi
      echo "${platform_name} batch approved; the scheduled runs send each item to the Slack manual channel when it is due."
    else
      echo "${platform_name} batch approved; the scheduled runs publish each item on its date."
    fi
    exit 0
  fi
  mv "$work/approved.json" "$manifest"
else
  gh issue view "$issue" --json body --jq .body > "$work/body.md"
  run_step node "$review" marker "$work/body.md" --out "$manifest"
fi
cp "$manifest" "$before"

# The live check and the manual hand-over run in main.mjs; their output is the log the report reads.
run_main() {
  local status
  set +e
  SOCIAL_COMMAND="$1" SOCIAL_MANIFEST="$manifest" node "$here/main.mjs" 2>&1 | tee "$log"
  status="${PIPESTATUS[0]}"
  set -e
  exit "$status"
}

if [ "$mode" = 'confirm' ]; then
  run_main confirm
fi

run_step node "$review" fetch "$manifest"

if [ "$publishing" = 'manual' ]; then
  if [ -n "$retry" ]; then
    echo "::warning::${platform_name} is in manual publishing mode; retry is ignored."
  fi
  run_main manual
fi

case "$platform" in
  facebook) publisher=(node "$skills/facebook-publish/scripts/publish-facebook.mjs" "$manifest" --execute) ;;
  youtube) publisher=(node "$skills/youtube-publish/scripts/publish-youtube.mjs" "$manifest" --execute) ;;
  instagram) publisher=(node "$skills/instagram-publish/scripts/publish-instagram.mjs" "$manifest" --execute --max "$instagram_max") ;;
  linkedin) publisher=(node "$skills/linkedin-publish/scripts/publish-linkedin.mjs" "$manifest" --execute --max "$linkedin_max") ;;
  x)
    # X rotates its OAuth 2.0 refresh token on every refresh: the publisher writes the new one to this file and the
    # rotate-secret step saves it to the X_REFRESH_TOKEN secret. Without a way to save it, refreshing would leave
    # the stored token dead, so the publisher is not run at all.
    if [ "${SOCIAL_SECRETS_WRITER:-false}" != 'true' ]; then
      echo "::error::X publishing rotates the X_REFRESH_TOKEN secret, which needs the secrets-app-client-id input (or SECRETS_APP_CLIENT_ID variable) and the SECRETS_APP_PRIVATE_KEY secret of a GitHub App with Secrets write. Nothing was published." | tee -a "$log"
      exit 1
    fi
    export X_REFRESH_TOKEN_OUT="$work/x-refresh-token"
    publisher=(node "$skills/x-publish/scripts/publish-x.mjs" "$manifest" --execute --max "$x_max")
    ;;
  threads) publisher=(node "$skills/threads-publish/scripts/publish-threads.mjs" "$manifest" --execute --max "$threads_max") ;;
esac
if [ -n "$retry" ]; then
  if [ "$unscheduled" = 'true' ]; then
    echo "::warning::${platform_name} resolves unknown items on its own; retry is ignored."
  else
    publisher+=(--retry "$retry")
  fi
fi

set +e
"${publisher[@]}" 2>&1 | tee "$log"
status="${PIPESTATUS[0]}"
set -e
if [ -n "${X_REFRESH_TOKEN_OUT:-}" ] && [ -s "$X_REFRESH_TOKEN_OUT" ]; then
  echo "::add-mask::$(tr -d '\r\n' < "$X_REFRESH_TOKEN_OUT")"
fi
if [ "$status" -ne 0 ] && grep -q 'invalid_grant' "$log"; then
  echo "::error::The OAuth refresh token was rejected (invalid_grant): it expired or was revoked. Authorize again and update the secret (Google consent screens in Testing mode issue tokens that expire after 7 days)."
fi
exit "$status"
