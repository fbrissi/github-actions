# aws-secrets

Assumes an AWS role through GitHub OIDC (`aws-actions/configure-aws-credentials`, account ID masked) and exports the
listed keys of one AWS Secrets Manager JSON secret to the following steps of the job. Every value line is registered
with `::add-mask::` first, then each key is written to `GITHUB_ENV` with a random heredoc delimiter, so multi-line
values such as PEM keys stay intact. Values are never printed: the step logs the exported and skipped key names only.
The role's temporary credentials stay inside the action (`output-env-credentials: false`): later steps never get
`AWS_*` credentials or region variables from it, so an agent cannot read the rest of the secret.

The reusable workflows of this repository run it right before each step that needs a credential, and clear the keys
right after, when the caller sets `aws-role-to-assume` and `secrets-id`; see
[Secrets from AWS Secrets Manager](../../docs/configuration.md#secrets-from-aws-secrets-manager).

## Usage

```yaml
permissions:
  contents: read
  id-token: write
steps:
  - uses: fbrissi/github-actions/actions/aws-secrets@v3
    with:
      role-to-assume: arn:aws:iam::123456789012:role/github-ai
      secret-id: ci/ai
      keys: AGENT_APP_PRIVATE_KEY
  - uses: actions/create-github-app-token@v3
    with:
      client-id: ${{ vars.AGENT_APP_CLIENT_ID }}
      private-key: ${{ env.AGENT_APP_PRIVATE_KEY }}
  - name: Clear secrets from AWS
    if: ${{ always() }}
    run: echo 'AGENT_APP_PRIVATE_KEY=' >> "$GITHUB_ENV"
```

Every later step of the job sees the exported variables, so load a key right before the step that needs it and clear
it (`echo 'NAME=' >> "$GITHUB_ENV"`, with `always()`) right after, as the workflows do for every key.

## Inputs

| Input | Default | Description |
|---|---|---|
| `role-to-assume` | required | AWS IAM role ARN assumed through GitHub OIDC. The job needs `id-token: write`. |
| `aws-region` | `us-east-1` | Region of the role session and the secret. |
| `secret-id` | required | Secrets Manager secret ID or ARN. Its value must be a JSON object. |
| `keys` | required | Comma-, space-, or newline-separated keys this job may export. |
| `map` | `""` | Newline-separated `TARGET=SOURCE` lines: exporting key TARGET reads the JSON key SOURCE. Keys without a line read their own name; lines for keys this step does not export are ignored. |
| `dotenv` | `""` | Variable name. With it, the keys are exported as `KEY='value'` lines of this one variable (a dotenv blob for [`runtime-env`](../runtime-env/README.md)) instead of one variable per key. |

## Rules

- The secret value must be one JSON object; anything else fails the step and nothing is exported.
- Each listed key must match `^[A-Z][A-Z0-9_]*$`; an invalid name fails the step before the secret is read.
- Only listed keys are exported; other keys in the secret are ignored. A listed key missing from the secret (or
  `null`) is skipped, so the job fails later as it would with a missing GitHub secret.
- `map` lets the exported name differ from the JSON key, for example `AGENT_APP_PRIVATE_KEY=AUTO_MERGE_APP_PRIVATE_KEY`
  exports `AGENT_APP_PRIVATE_KEY` with the value of `AUTO_MERGE_APP_PRIVATE_KEY`. Every line must be `TARGET=SOURCE`
  with both names matching `^[A-Z][A-Z0-9_]*$` and no TARGET repeated; an invalid line fails the step before the secret
  is read, and the error names the line number, never its text. A SOURCE missing from the secret is skipped like a
  missing key.
- String values are exported as they are; other JSON values as compact JSON.
- With `dotenv`, each found key becomes one `KEY='value'` line of that variable (the `runtime-env` action drops the
  outer quotes, so the value comes back exactly); every value is masked first and the log names the keys only. A
  multi-line value fails the step and nothing is exported. An empty `keys` list then exports nothing and succeeds, so a
  caller can gate the blob by passing no keys. The workflows use it for `runtime-env-keys` (see
  [Runtime environment](../../docs/delivery/runtime-environment.md)).
- The runner needs `aws` (AWS CLI v2) and `jq`; GitHub-hosted runners and the
  [actions-runner image](../../images/actions-runner/README.md) have both.

The role needs `secretsmanager:GetSecretValue` on the secret, plus `kms:Decrypt` on its key when the secret uses a
customer managed KMS key.

Run the tests with `node --test actions/aws-secrets/*.test.mjs`.
