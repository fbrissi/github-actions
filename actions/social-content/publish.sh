#!/usr/bin/env bash
# Restores one approved batch and runs its deterministic publisher (no LLM). Modes:
#   approve  stamp the approval from the /aprove comment (review-batch.mjs approve); Facebook and YouTube publish
#            right away (native scheduling), Instagram, LinkedIn, X, Threads, and any platform in manual publishing
#            mode are only validated and recorded for the scheduled runs.
#   resume   restore the manifest from the issue marker and publish (manual run, optionally with --retry ids).
#   item     restore the manifest and publish one approved item now, outside its date (`--item <id>`), or a done item
#            again as a new post (`--item <id> --repeat`): the publish and republish commands and manual runs with
#            `item`. Facebook and YouTube publish it at once instead of scheduling; manual mode hands it out now.
#   sweep    same as resume, for the scheduled runs. A platform whose profile sets `platforms.<p>.publishing: manual`
#            runs its publisher with --manual (a ready-to-paste package per due item, recorded as `manual`, no API),
#            then main.mjs deliver-manual sends the packages to the Slack manual channel.
#   confirm  restore the manifest and check that natively scheduled Facebook or YouTube items went live (no publisher).
# Writes manifest, before, log, publishing, and recorded to GITHUB_OUTPUT before publishing, so later steps can report.
set -euo pipefail

mode="${SOCIAL_MODE:?SOCIAL_MODE is required}"
issue="${SOCIAL_ISSUE:?SOCIAL_ISSUE is required}"
platform="${SOCIAL_PLATFORM:?SOCIAL_PLATFORM is required}"
skills="${SOCIAL_SKILLS_DIR:?SOCIAL_SKILLS_DIR is required}"
profile="${SOCIAL_PROFILE:-docs/ai/social-content.md}"
retry="${SOCIAL_RETRY:-}"
item="${SOCIAL_ITEM:-}"
repeat="${SOCIAL_REPEAT:-false}"
instagram_max="${SOCIAL_INSTAGRAM_MAX:-1}"
linkedin_max="${SOCIAL_LINKEDIN_MAX:-1}"
x_max="${SOCIAL_X_MAX:-1}"
threads_max="${SOCIAL_THREADS_MAX:-1}"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
work="${SOCIAL_WORK_DIR:-${RUNNER_TEMP:?RUNNER_TEMP is required}/social-batch}/${issue}"

case "$mode" in approve | resume | sweep | confirm | item) ;; *) echo "::error::Unknown mode '${mode}'."; exit 1 ;; esac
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
case "$repeat" in true | false) ;; *) echo "::error::repeat must be true or false, got '${repeat}'."; exit 1 ;; esac
if [ "$mode" = 'item' ]; then
  if ! [[ "$item" =~ ^[A-Za-z0-9._-]+$ ]]; then
    echo "::error::item mode needs one item id (letters, digits, '.', '_', '-'), got '${item}'."
    exit 1
  fi
elif [ -n "$item" ] || [ "$repeat" = 'true' ]; then
  echo "::error::item and repeat are only used in item mode, not ${mode}."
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
for name in INSTAGRAM_MEDIA_PREFIX INSTAGRAM_USER_ID YOUTUBE_DAILY_UPLOAD_LIMIT FACEBOOK_GRAPH_VERSION R2_ENDPOINT R2_ACCOUNT_ID R2_REGION LINKEDIN_API_VERSION LINKEDIN_DAILY_CALLS THREADS_TOKEN_REFRESHED_AT; do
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

# The live check and the Slack delivery of manual packages run in main.mjs; their output goes to the log too.
run_main() {
  local status
  set +e
  SOCIAL_COMMAND="$1" SOCIAL_MANIFEST="$manifest" SOCIAL_BEFORE="$before" node "$here/main.mjs" 2>&1 | tee -a "$log"
  status="${PIPESTATUS[0]}"
  set -e
  exit "$status"
}

if [ "$mode" = 'confirm' ]; then
  run_main confirm
fi

# Manual mode needs somewhere to deliver: check it before the publisher records anything as handed out.
if [ "$publishing" = 'manual' ] && { [ -z "${SLACK_BOT_TOKEN:-}" ] || [ -z "${SOCIAL_SLACK_MANUAL_CHANNEL:-}" ]; }; then
  echo "::error::${platform_name} is in manual publishing mode, which needs the SLACK_BOT_TOKEN secret and the slack-manual-channel input. Nothing was handed out." | tee -a "$log"
  exit 1
fi

run_step node "$review" fetch "$manifest"

max=()
case "$platform" in
  facebook) publisher=(node "$skills/facebook-publish/scripts/publish-facebook.mjs" "$manifest" --execute) ;;
  youtube) publisher=(node "$skills/youtube-publish/scripts/publish-youtube.mjs" "$manifest" --execute) ;;
  instagram)
    publisher=(node "$skills/instagram-publish/scripts/publish-instagram.mjs" "$manifest" --execute)
    max=(--max "$instagram_max")
    ;;
  linkedin)
    publisher=(node "$skills/linkedin-publish/scripts/publish-linkedin.mjs" "$manifest" --execute)
    max=(--max "$linkedin_max")
    ;;
  x)
    # X rotates its OAuth 2.0 refresh token on every refresh: the publisher writes the new one to this file (it
    # refuses to run without it) and the rotate-secret step saves it to the X_REFRESH_TOKEN secret. Without a way to
    # save it, refreshing would leave the stored token dead, so the API publisher is not run at all.
    if [ "$publishing" = 'api' ] && [ "${SOCIAL_SECRETS_WRITER:-false}" != 'true' ]; then
      echo "::error::X publishing rotates the X_REFRESH_TOKEN secret, which needs the secrets-app-client-id input (or SECRETS_APP_CLIENT_ID variable) and the SECRETS_APP_PRIVATE_KEY secret of a GitHub App with Secrets write. Nothing was published." | tee -a "$log"
      exit 1
    fi
    export X_REFRESH_TOKEN_OUT="$work/x-refresh-token"
    publisher=(node "$skills/x-publish/scripts/publish-x.mjs" "$manifest" --execute)
    max=(--max "$x_max")
    ;;
  threads)
    # The publisher refreshes the 60-day token when it is at least 24 hours old (THREADS_TOKEN_REFRESHED_AT, the
    # secret's update time) and writes it here; the rotate-secret step saves it. Without a secrets App it is not
    # refreshed, and the stored token keeps working until it expires.
    if [ "${SOCIAL_SECRETS_WRITER:-false}" = 'true' ]; then
      export THREADS_ACCESS_TOKEN_OUT="$work/threads-access-token"
    fi
    publisher=(node "$skills/threads-publish/scripts/publish-threads.mjs" "$manifest" --execute)
    max=(--max "$threads_max")
    ;;
esac
if [ "$mode" = 'item' ]; then
  # One item, whatever its date and the per-run limit; --repeat publishes a done item again as a new post.
  publisher+=(--item "$item")
  if [ "$repeat" = 'true' ]; then
    publisher+=(--repeat)
  fi
else
  publisher+=(${max[@]+"${max[@]}"})
fi
if [ "$publishing" = 'manual' ]; then
  # The publisher calls no API: it writes one ready-to-paste package per due item and records it as `manual`.
  publisher+=(--manual --package-dir "$work/manual")
fi
if [ -n "$retry" ]; then
  if [ "$mode" = 'item' ] && [ "$repeat" = 'true' ] && [ "$publishing" = 'api' ] && [ "$retry" = "$item" ] && [ "$unscheduled" != 'true' ]; then
    # A repetition the publisher could not confirm (Facebook, YouTube): the person checked it is not live.
    publisher+=(--retry "$item")
  elif [ "$mode" = 'item' ] && [ "$repeat" = 'true' ] && [ "$publishing" = 'api' ] && [ "$retry" = "$item" ]; then
    echo "::warning::${platform_name} resolves an unconfirmed repetition on its own; retry is ignored."
  elif [ "$mode" = 'item' ] && [ "$publishing" = 'manual' ]; then
    echo "::warning::${platform_name} is in manual publishing mode; retry is ignored."
  elif [ "$mode" = 'item' ]; then
    echo "::warning::retry is ignored when publishing one item, except retry=<item> with repeat to post again a repetition that is not live."
  elif [ "$publishing" = 'manual' ]; then
    echo "::warning::${platform_name} is in manual publishing mode; retry is ignored."
  elif [ "$unscheduled" = 'true' ]; then
    echo "::warning::${platform_name} resolves unknown items on its own; retry is ignored."
  else
    publisher+=(--retry "$retry")
  fi
fi

set +e
"${publisher[@]}" 2>&1 | tee "$log"
status="${PIPESTATUS[0]}"
set -e
for out in "${X_REFRESH_TOKEN_OUT:-}" "${THREADS_ACCESS_TOKEN_OUT:-}"; do
  if [ -n "$out" ] && [ -s "$out" ]; then
    echo "::add-mask::$(tr -d '\r\n' < "$out")"
  fi
done
if [ "$status" -ne 0 ] && grep -q 'invalid_grant' "$log"; then
  echo "::error::The OAuth refresh token was rejected (invalid_grant): it expired or was revoked. Authorize again and update the secret (Google consent screens in Testing mode issue tokens that expire after 7 days)."
fi
if [ "$status" -eq 0 ] && [ "$publishing" = 'manual' ]; then
  run_main deliver-manual
fi
exit "$status"
