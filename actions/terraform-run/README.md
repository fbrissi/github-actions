# terraform-run

Runs one Terraform root of [`terraform.yml`](../../docs/workflows/terraform.md) against an S3 backend, after
installing Terraform and assuming an AWS role through GitHub OIDC (the job needs `id-token: write`).

| Mode | What it does |
|---|---|
| `plan` | `init` (S3 backend with `encrypt` and `use_lockfile`), `fmt -check -recursive`, `validate`, `plan -detailed-exitcode`; hashes the plan file and replaces the plan's output with `show` of that file; uploads the plan to `s3://<bucket>/<plans-prefix>/<root>/pr-<n>/<sha>.tfplan` with SSE-KMS and writes the counts. Outcome `changes` or `no-changes`; unformatted files fail the step after the upload. |
| `check` | `init`, downloads the saved plan of `sha`, refuses it unless its SHA-256 starts with `plan-sha256`, `show`s it. Runs with the plan role, before the environment approval. |
| `apply` | `init`, downloads the saved plan of `sha`, refuses it unless its SHA-256 starts with `plan-sha256`, `show`s it, `apply` it, deletes it. Fails when there is no saved plan, the hash differs, or Terraform finds it stale. |
| `unlock` | `init`, `force-unlock -force <lock-id>`. |

The plan file and `terraform show -json` hold every value Terraform knows: the JSON is reduced to counts in a pipe and
the plan file stays in `RUNNER_TEMP` only until it is uploaded or applied. With `env-secret-id`, each key of that
Secrets Manager JSON secret is masked and exported as an environment variable. Keys must be Terraform variables
(`TF_VAR_<name>`; declare credentials `ephemeral = true` so saved plans do not store them), and every value line is also written to `RUNNER_TEMP/terraform-secret-values` (mode 0600) so
`terraform-pr render` replaces it in comments.

Outputs: `outcome`, `text-file` (output for the comment), `summary-file` (plan counts), `plan-sha256`. Inputs are documented in
[`action.yml`](action.yml).
