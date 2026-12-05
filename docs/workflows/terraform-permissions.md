# Terraform Permissions

`.github/workflows/terraform-permissions.yml` compares the Cloudflare API token Terraform uses with the calling
repository's permission manifest, so a new resource type that needs a permission the token lacks fails in CI instead
of in the HCP Terraform apply after merge. See [`terraform-permissions`](../../actions/terraform-permissions/README.md) for
the manifest format, the checks, and their limits.

```yaml
  terraform-permissions:
    name: Terraform / Cloudflare token permissions
    uses: fbrissi/github-actions/.github/workflows/terraform-permissions.yml@v2
    permissions:
      contents: read
    with:
      change-pattern: '^(terraform/|\.github/workflows/quality-checks\.yml$)'
    secrets:
      CLOUDFLARE_API_TOKEN: ${{ secrets.CLOUDFLARE_API_TOKEN }}
```

Call it from a `pull_request` workflow (never `pull_request_target`) that also runs on pushes to the default branch,
and make it required: do not merge while it is red, because the release apply would fail the same way.

| Input | Default | Description |
|---|---|---|
| `manifest` | `terraform/cloudflare-token-permissions.json` | Permission manifest path. |
| `terraform-directory` | `terraform` | Directory scanned for `*.tf` files. |
| `mode` | `auto` | `auto` runs the live check on pull requests changing `change-pattern`, default-branch pushes, and other events; `static` or `live` force one. |
| `change-pattern` | `^terraform/` | Extended regex matched against the files a pull request changes. |
| `runs-on` | `CI_RUNNER`, then `ubuntu-latest` | Runner label, or a JSON `runs-on` value (`{"group":"..."}`). |

| Secret | Description |
|---|---|
| `CLOUDFLARE_API_TOKEN` | The Terraform Cloudflare token. Fork and Dependabot pull requests have none and get a "not checked" warning; any other run without it fails. |
