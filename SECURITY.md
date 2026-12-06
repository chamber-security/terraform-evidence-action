# Security policy

Please report suspected vulnerabilities privately through GitHub's **Report a
vulnerability** flow for this repository, or by email as Chamber's
[vulnerability disclosure policy](https://chambersecurity.io/docs/vulnerability-disclosure/)
describes. That policy sets out what's in scope, what to expect and the good-faith
safe harbor. Do not open a public issue containing a token, Terraform output,
repository metadata, or a reproduction with customer data.

Supported releases are the current immutable `v1.x.y` release and the moving `v1`
major tag. Security fixes are shipped in a new immutable release. Repository rulesets
let only the promotion workflow's GitHub App create release tags or move `v1`, and
nobody can move or delete a `v1.x.y` tag. The workflow tags only a commit that reached
`main` through a pull request and passed CI; GitHub doesn't require an approving
review before that merge. `v1` is moved, and its release marked Latest, by a separate
run once the release's acceptance has passed. [RELEASING.md](RELEASING.md) describes the procedure. Customers with strict
supply-chain controls should pin a release's full commit SHA rather than `v1`.

This repository takes issues but not outside pull requests; see
[CONTRIBUTING.md](CONTRIBUTING.md). Never report a vulnerability in a public issue.

## Trust and data boundary

The Action asks GitHub for an OIDC token with the exact Chamber evidence audience.
The token is masked immediately and is never written to a multipart field, log,
artifact, cache, or file. Each HTTP retry gets a fresh token. A retry is allowed only
before any request-body byte has begun; a disconnect after streaming starts is
reported as ambiguous and requires a new Action execution.

`terraform show -json` stdout is streamed through gzip directly to Chamber. The
Action does not buffer it as a whole, redirect it to disk, or print it. It never runs
`terraform state pull`, reads Terraform backend files, installs Terraform, or accepts
cloud/backend credentials. Stderr is counted only up to a bound and never retained or
printed. Terraform runs with the null device in place of the step's output,
environment, path, state and summary files, so a wrapper that records output
through them, such as `hashicorp/setup-terraform`'s, writes nowhere.
Releases before 1.0.5 didn't do this: with that wrapper on, the evidence step's
`stdout` output held the plan or state JSON. A wrapper left on still holds the tool's
whole stdout and stderr in the runner's memory before it writes them to the null
device; set `terraform_wrapper: false` or `tofu_wrapper: false` to avoid that. On
Windows the Action can't start a wrapper at all, so turn it off there.

The Action starts Terraform, OpenTofu and Git by absolute path, found on `PATH` with
relative and empty entries skipped, so files in the checked-out repository can't stand
in for them. The commands get that same `PATH`, so a wrapper's `#!/usr/bin/env node`
can't find a program in the repository either. Terraform runs with `TF_LOG` and `TF_LOG_PATH` unset, so it writes no
debug log, and Git gets only the environment it needs to read the commit. When a
capture stops, the Action ends the tool's whole process group, so a wrapper's child
doesn't outlive it.

Chamber treats the transport as GitHub-authenticated but the checkout, outcome, and
evidence association as client-attested. See the README for the documented Terraform
format and state-observability limits.
