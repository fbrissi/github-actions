# aws-secrets

Assumes an AWS role through GitHub OIDC (`aws-actions/configure-aws-credentials`, account ID masked) and exports the
listed keys of one AWS Secrets Manager JSON secret to the following steps of the job. Every value line is registered
with `::add-mask::` first, then each key is written to `GITHUB_ENV` with a random heredoc delimiter, so multi-line
values such as PEM keys stay intact. Values are never printed: the step logs the exported and skipped key names only.
The role's temporary credentials stay inside the action (`output-env-credentials: false`): later steps never get
`AWS_*` credentials or region variables from it, so an agent cannot read the rest of the secret.

The reusable workflows of this repository run it as the first step of each job that needs a credential, when the
caller sets `aws-role-to-assume` and `secrets-id`; see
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
      keys: AGENT_APP_PRIVATE_KEY,ANTHROPIC_API_KEY
  - uses: actions/create-github-app-token@v3
    with:
      client-id: ${{ vars.AGENT_APP_CLIENT_ID }}
      private-key: ${{ env.AGENT_APP_PRIVATE_KEY }}
  - name: Clear app private key
    run: echo 'AGENT_APP_PRIVATE_KEY=' >> "$GITHUB_ENV"
```

Every later step of the job sees the exported variables, so clear a key (`echo 'NAME=' >> "$GITHUB_ENV"`) right after
the step that needs it, as the workflows do for App private keys.

## Inputs

| Input | Default | Description |
|---|---|---|
| `role-to-assume` | required | AWS IAM role ARN assumed through GitHub OIDC. The job needs `id-token: write`. |
| `aws-region` | `us-east-1` | Region of the role session and the secret. |
| `secret-id` | required | Secrets Manager secret ID or ARN. Its value must be a JSON object. |
| `keys` | required | Comma- or newline-separated keys this job may export. |

## Rules

- The secret value must be one JSON object; anything else fails the step and nothing is exported.
- Each listed key must match `^[A-Z][A-Z0-9_]*$`; an invalid name fails the step before the secret is read.
- Only listed keys are exported; other keys in the secret are ignored. A listed key missing from the secret (or
  `null`) is skipped, so the job fails later as it would with a missing GitHub secret.
- String values are exported as they are; other JSON values as compact JSON.
- The runner needs `aws` (AWS CLI v2) and `jq`; GitHub-hosted runners and the
  [actions-runner image](../../images/actions-runner/README.md) have both.

The role needs `secretsmanager:GetSecretValue` on the secret, plus `kms:Decrypt` on its key when the secret uses a
customer managed KMS key.

Run the tests with `node --test actions/aws-secrets/*.test.mjs`.
