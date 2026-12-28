#!/usr/bin/env bash
# Create the empty GitHub Environment `privileged` for this repo.
# Required reviewers, deployment-branch rules, and secrets must still be set in the GitHub UI —
# see docs/ci-secrets.md. Requires `gh` authenticated with admin rights on the repository.
set -euo pipefail

if ! command -v gh >/dev/null 2>&1; then
  echo "gh is required (https://cli.github.com/)" >&2
  exit 1
fi

# Prefer the repo gh is pointed at (so a fork or renamed remote just works). GITHUB_REPOSITORY wins
# if the caller set it. Fail closed if we can't resolve a name: silently defaulting to a hardcoded
# repo could create/modify the environment on the WRONG repository.
if [ -n "${GITHUB_REPOSITORY:-}" ]; then
  REPO="$GITHUB_REPOSITORY"
elif REPO="$(gh repo view --json nameWithOwner -q .nameWithOwner 2>/dev/null)" && [ -n "$REPO" ]; then
  :
else
  echo "Could not determine the repository. Set GITHUB_REPOSITORY, or run inside a gh-authenticated clone." >&2
  exit 1
fi
ENV_NAME="privileged"

echo "Ensuring Environment '${ENV_NAME}' exists on ${REPO}…"
# A bodyless PUT to /environments/{name} is a FULL REPLACE, not a no-op: re-running it against an
# already-configured environment would silently reset every protection rule (required reviewers,
# deployment-branch restriction, wait timer) to none. So probe first and create ONLY on a confirmed
# 404 — a 403, rate limit, or transient network error must NOT be mistaken for "absent" and fall
# through to the protection-wiping PUT. Fail closed on any non-404 error.
set +e
probe="$(gh api --include "repos/${REPO}/environments/${ENV_NAME}" 2>&1)"
probe_status=$?
set -e
if [ "$probe_status" -eq 0 ]; then
  echo "Environment '${ENV_NAME}' already exists — leaving its protection rules untouched."
  echo "(Not re-PUTting: a bodyless PUT would wipe reviewers, branch rules, and the wait timer.)"
elif printf '%s\n' "$probe" | grep -qiE '^HTTP/[0-9.]+ 404\b'; then
  gh api --method PUT "repos/${REPO}/environments/${ENV_NAME}" >/dev/null
  echo "Created empty Environment '${ENV_NAME}' — NOT YET PROTECTED."
  echo "It has no required reviewers, no branch restriction, and no secrets until you finish the"
  echo "steps below. Do not treat '${ENV_NAME}' as hardened until docs/ci-secrets.md is fully applied."
else
  echo "Could not determine whether Environment '${ENV_NAME}' exists (the API returned an error other" >&2
  echo "than 404). Refusing to touch it — a blind PUT could wipe its protection rules. First response line:" >&2
  printf '%s\n' "$probe" | head -n1 >&2
  exit 1
fi
echo
echo "Still required in the GitHub UI (Settings → Environments → ${ENV_NAME}):"
echo "  1. Required reviewers (at least one maintainer)"
echo "  2. Deployment branches: main (add a narrow pattern such as 'bench/*' only if you want the"
echo "     allow_branch dispatch on bench-matrix/bench-smoke to reach a pre-merge branch — without"
echo "     it, a branch dispatch is refused here regardless of the workflow's own gate)"
echo "  3. Move provider secrets onto this environment; delete repository-level copies"
echo
echo "Secret checklist:"
# >>> generated: provider-secret-checklist — bun run generate-provider-wiring
echo "  E2B_API_KEY, DAYTONA_API_KEY, BL_API_KEY, BL_WORKSPACE"
echo "  MSB_API_KEY, MODAL_TOKEN_ID, MODAL_TOKEN_SECRET, NOVITA_API_KEY"
echo "  RUN_CLOUD_API_KEY, TAMA_TOKEN, BOAT_API_KEY, FREESTYLE_API_KEY"
echo "  BREZEL_API_KEY, DIGITAL_OCEAN_TOKEN, BASETEN_API_KEY, CREATEOS_API_KEY"
echo "  TANGLE_API_KEY, CATHEDRAL_API_KEY"
# <<< end generated: provider-secret-checklist
echo "  VERCEL_TOKEN, VERCEL_ORG_ID, VERCEL_PROJECT_ID (Vercel bootstrap)"
echo
echo "Also required outside this Environment (see docs/ci-secrets.md):"
echo "  - 'Allow GitHub Actions to create and approve pull requests' on"
echo "  - main ruleset: code-owner review on, approving-review count 0"
echo "  - CODEOWNERS: '* @dbworku' + ownerless overrides for LEADERBOARD.md and data/dataset/ only"
echo
echo "Full runbook: docs/ci-secrets.md"
