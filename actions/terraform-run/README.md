# terraform-run

Runs one Terraform root of [`terraform.yml`](../../docs/workflows/terraform.md) against an S3 backend, after
installing Terraform and assuming an AWS role through GitHub OIDC (the job needs `id-token: write`).

| Mode | What it does |
|---|---|
| `plan` | `init` (S3 backend with `encrypt` and `use_lockfile`), `fmt -check -recursive`, `validate`, `plan -detailed-exitcode`; uploads the plan to `s3://<bucket>/<plans-prefix>/<root>/pr-<n>/<sha>.tfplan` with SSE-KMS and writes the counts. Outcome `changes` or `no-changes`; unformatted files fail the step after the upload. |
| `apply` | `init`, downloads the saved plan of `sha`, `apply` it, deletes it. Fails when there is no saved plan or Terraform finds it stale. |
| `unlock` | `init`, `force-unlock -force <lock-id>`. |

The plan file and `terraform show -json` hold every value Terraform knows: the JSON is reduced to counts in a pipe and
the plan file stays in `RUNNER_TEMP` only until it is uploaded or applied. With `env-secret-id`, each key of that
Secrets Manager JSON secret is masked and exported as an environment variable (names must be upper case and not
start with `GITHUB_`, `RUNNER_`, `ACTIONS_`, or `AWS_`).

Outputs: `outcome`, `text-file` (output for the comment), `summary-file` (plan counts). Inputs are documented in
[`action.yml`](action.yml).
