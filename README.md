# Chamber Terraform evidence Action

This public JavaScript Action streams documented `terraform show -json` or
`tofu show -json` plan or post-apply state evidence from your GitHub runner to
Chamber. It works the same for Terraform and OpenTofu. GitHub Actions OIDC
authenticates the installed repository, so there is no Chamber secret, organization
ID, Source ID, binding ID, backend credential, or second Chamber-console setup step.

The Action requires Terraform or OpenTofu and a checked-out Git repository. It runs
natively on GitHub-hosted or self-hosted runners using GitHub's Node 24 Action runtime;
there is no Node setup step. It does not install Terraform or OpenTofu.

## Plan evidence

Save the binary plan and invoke Chamber immediately afterwards. The Action never
uploads the binary file; it runs `terraform show -json -- ./<plan-file>` (or
`tofu show -json -- ./<plan-file>`) and streams its stdout.

```yaml
permissions:
  contents: read
  id-token: write

steps:
  - uses: actions/checkout@v6
  - uses: hashicorp/setup-terraform@v4

  - id: plan
    working-directory: terraform/${{ matrix.environment }}
    run: terraform plan -out=tfplan

  - name: Send Terraform plan evidence to Chamber
    if: ${{ always() && steps.plan.outcome == 'success' }}
    uses: chamber-security/terraform-evidence-action@v1
    with:
      evidence: plan
      working-directory: terraform/${{ matrix.environment }}
      plan-file: tfplan
```

Plan evidence is candidate-only. A plan from a [trusted run](#trusted-runs) can make
the matching exact-commit PR analysis more precise, including known cardinality,
values, deletes, and replacements; a plan from any other run can only make it
stricter. A plan never becomes canonical state and never proves an apply happened.

## Post-apply state evidence

Invoke the same Action after apply with `always()` so a failed or partial apply can
still report the complete state observable at capture time. A failed `terraform show`
or `tofu show` records only a safe failed-capture receipt; it cannot change
currentness.

```yaml
- id: apply
  working-directory: terraform/${{ matrix.environment }}
  run: terraform apply -auto-approve tfplan

- name: Send post-apply state evidence to Chamber
  if: ${{ always() && steps.apply.outcome != 'skipped' }}
  uses: chamber-security/terraform-evidence-action@v1
  with:
    evidence: state
    production: "true" # Use false only when entirely non-production.
    working-directory: terraform/${{ matrix.environment }}
    apply-outcome: ${{ steps.apply.outcome }}
```

State is applied-presence and provider-identity evidence for one binding. Active
Source HCL remains intended configuration and cloud observation remains observed
reality. Chamber records the reported apply outcome honestly.

## OpenTofu

Install OpenTofu instead of Terraform and run `tofu`. The Action uses whichever of
`terraform` and `tofu` is installed and tells Chamber which one ran. If a job installs
both, set `tool` to the one that runs the root; the Action asks for it rather than
guess.

```yaml
steps:
  - uses: actions/checkout@v6
  - uses: opentofu/setup-opentofu@v2

  - id: plan
    working-directory: tofu/${{ matrix.environment }}
    run: tofu plan -out=tfplan

  - name: Send OpenTofu plan evidence to Chamber
    if: ${{ always() && steps.plan.outcome == 'success' }}
    uses: chamber-security/terraform-evidence-action@v1
    with:
      evidence: plan
      working-directory: tofu/${{ matrix.environment }}
      plan-file: tfplan
      tool: tofu # Optional when only OpenTofu is installed.
```

State evidence works the same way after `tofu apply`. OpenTofu's state and plan
encryption needs nothing from the Action: `tofu show -json` decrypts with the key
configuration the job already has, and the Action never reads state files.

## Windows runners

On Windows, turn off the wrapper that the setup action installs by default:

```yaml
- uses: hashicorp/setup-terraform@v4
  with:
    terraform_wrapper: false
```

For OpenTofu, set `tofu_wrapper: false` on `opentofu/setup-opentofu`. The Action
never starts a shell, so on Windows it looks only for `terraform.exe` or `tofu.exe`
and never runs a script. The wrapper renames the tool and puts a script in its place,
so with it on the Action records a failed capture instead of evidence.

## Directories, workspaces, and `instance`

`working-directory` is repository-relative and defaults to `.`. GitHub expands
expressions before the Action receives them. Absolute paths, `..` escapes, symlinked
path components, a symlinked plan file, and any path resolving outside
`GITHUB_WORKSPACE` are rejected.

Different Terraform roots need no instance:

```yaml
working-directory: terraform/${{ matrix.environment }}
```

If one root is independently applied to multiple states, pass a stable instance:

```yaml
working-directory: terraform
instance: ${{ matrix.environment }}
```

Without an explicit instance, the Action runs `terraform workspace show` (or
`tofu workspace show`) before anything else, and a non-default workspace becomes the
instance; the default workspace uses Chamber's implicit default selector. With an
explicit instance it doesn't run. If workspace discovery fails, state capture ends
safely without guessing. Plan evidence may be retained with an unknown target but
will not be selected for an instance.

Two opaque backends using the same repository directory and default workspace are
indistinguishable in documented `terraform show -json`. Chamber cannot always warn
about this case. Supply `instance`; the Action deliberately does not inspect backend
metadata or run `terraform state pull`.

Use `source-ref` only when the same directory has multiple active long-lived Chamber
Sources and the actual workflow ref cannot select the intended track. It accepts the
Source's ref, never a Chamber Source ID, and cannot make an unverified checkout ref
authoritative.

## Branch behavior

Plans from pull request branches remain proposed evidence and do not create an
off-source execution finding. Post-apply state is admissible from any branch or tag,
but state from a run the Source doesn't [trust](#trusted-runs) can only add a
production declaration, never withdraw one. Chamber compares verified execution provenance with all currently active Sources:
registered alternate Sources are intended, while current off-source instances or
attributable changes can warn. A no-op off-source apply records history without
marking every resource changed. When active Source facts catch up, current warnings
resolve and execution history remains.

Do not combine `pull_request_target` with checkout of untrusted pull-request code.

A plan counts for a pull request only when the run's OIDC token proves that pull
request: a `pull_request` run for it, a `pull_request_target` run for its head and
base when no other pull request shares them, or a `push` or `workflow_dispatch` run
on its head branch at its head commit, in the same repository rather than a fork. Plans from other runs, such as
comment-triggered or merge queue runs, never count for a pull request.

## Trusted runs

`terraform plan` runs code from the repository, so a pull request's author can shape
any plan their own run submits. Chamber therefore trusts a run's evidence only when
the Source names the run's GitHub environment, and optionally its reusable workflow,
under **Trusted evidence** on the Source's **Evidence** tab. Evidence from any other
run can only make a pull request's check stricter: a value only the plan knows stays
unknown, a planned delete doesn't remove a declared grant, and state can't withdraw a
production declaration.

GitHub issues a job in an environment its OIDC token only after the environment's
protection rules pass, and that is what Chamber trusts. Protect the environment with
a person's approval of each run: add required reviewers, turn on **Prevent
self-review** and turn off **Allow administrators to bypass configured protection
rules**. Approving a run lets that pull request's workflow and Terraform send trusted
evidence, so approve only runs of pull requests you've reviewed. **Prevent
self-review** only stops whoever started a run approving it, so a pull request's
author can still approve a re-run someone else started. Deployment branch limits
don't protect a job that plans a pull request; use them only for a job that runs after
merge, such as one that sends state. Then run the job in it:

```yaml
jobs:
  plan:
    environment: terraform-plan
    permissions:
      contents: read
      id-token: write
```

A reusable workflow alone is never trusted, since the pull request decides what calls
it and with which inputs. The environment must match exactly, apart from letter case,
and only evidence Chamber receives after the Source's setting last changed is trusted.

## Inputs and outputs

| Input               | Required | Default        | Meaning                                                                                                                                                                                                                             |
| ------------------- | -------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `evidence`          | yes      | —              | `plan` or `state`                                                                                                                                                                                                                   |
| `working-directory` | no       | `.`            | Repository-relative Terraform root                                                                                                                                                                                                  |
| `plan-file`         | plan     | —              | Saved binary plan path relative to the root                                                                                                                                                                                         |
| `instance`          | no       | inferred       | Stable multiple-state discriminator                                                                                                                                                                                                 |
| `source-ref`        | no       | automatic      | Active Source ref for rare ambiguity                                                                                                                                                                                                |
| `production`        | state    | —              | Required explicit `true` if any resources are production (including mixed states), or `false` if entirely non-production. No default.                                                                                               |
| `apply-outcome`     | state    | —              | `success`, `failure`, or `cancelled`; `skipped` is rejected                                                                                                                                                                         |
| `tool`              | no       | detected       | `terraform` or `tofu`: the tool that runs the root. Required only when a job installs both                                                                                                                                          |
| `failure-mode`      | no       | `warn`         | `warn` preserves the plan or apply step's outcome; `error` fails this step too                                                                                                                                                      |
| `endpoint`          | no       | production API | `https://api.chambersecurity.io/integrations/github-actions/terraform-evidence`. Override only for tunnel and integration testing. Only the host may change, the Action warns whenever it does, and the OIDC audience never changes |

Outputs are `status`, `invocation-id`, optional `revision-id`, optional `scan-id`
(the estate scan accepted evidence requested), and `analysis-status`.
`assessment-id` is a deprecated alias of `scan-id`, kept for workflows that read it.
Chamber diagnostics become safe GitHub notice/warning/error annotations. They never
contain Terraform values or raw stderr.

## Minimisation and transport

Before running `terraform show` or `tofu show`, the Action sends the bounded `start`
metadata to a Chamber preflight with a fresh GitHub OIDC token for the exact fixed
audience. When `instance` is omitted, the workspace discovery above runs first to
fill in that metadata.
Chamber validates the immutable repository, live installation, workflow context and
metadata, then returns a short-lived request-bound grant. The Action marks that grant
as a runner secret, obtains a second fresh OIDC token, and begins the multipart
upload. This explicit handshake works through ordinary HTTP proxies and Cloudflare;
it does not rely on intermediaries relaying HTTP `100 Continue`. On a runner behind a
proxy, the Action sends its requests to Chamber through `HTTPS_PROXY` and honours
`NO_PROXY`, as GitHub's own OIDC token request does.

Only a failed preflight can be retried. Once any upload body byte may have been
consumed, a disconnect is reported as ambiguous and a new Action execution must
create a fresh submission.

Terraform stdout is streamed through gzip into the ordered
`start`/`evidence`/`completion` multipart protocol. Raw JSON, OIDC tokens, plan files,
variables, outputs, Terraform values, and stderr are never logged or stored by this
Action. Chamber synchronously validates and reduces the document and does not retain
the raw payload. Every command the Action starts gets the null device in place of the
step's output, environment, path, state and summary files. A wrapper that records
output through them, such as the ones `hashicorp/setup-terraform` and
`opentofu/setup-opentofu` install by default, so writes nowhere, and the tool's output
never becomes a step output. The transport proves GitHub issued a token to the admitted
repository; checkout/outcome/evidence association remains client-attested rather than
cryptographic proof of a local command.

## Pinning

`@v1` follows compatible v1 releases. Only Chamber's release workflow can create a
`v1.x.y` tag or move `v1`; it tags only a commit that reached `main` through a pull
request and passed CI, and `v1` is moved, and its release marked Latest, by a
separate run once the release's acceptance has passed.
Customers with strict supply-chain controls should still pin the full immutable commit
SHA, and use release notes or Dependabot to update it deliberately:

```yaml
uses: chamber-security/terraform-evidence-action@<full-commit-sha>
```

Release integrity and the committed bundle procedure are documented in
[RELEASING.md](RELEASING.md); vulnerability reporting is in
[SECURITY.md](SECURITY.md). To report a bug or ask for a feature, open an issue; see
[CONTRIBUTING.md](CONTRIBUTING.md).
