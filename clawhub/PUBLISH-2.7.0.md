# Manual ClawHub skill publication: 2.7.0

This updates the separately published `@axonflow/governance-policies` skill. It does **not** publish the `@axonflow/openclaw` code plugin to npm or ClawHub.

## Reviewed bundle

- Source folder: `clawhub/2.7.0`
- Uploaded file: `clawhub/2.7.0/SKILL.md`
- SHA-256: `5d4112bfa820bf63ee284b66f8672667970e093648894e6d2a5254be9c170e58` (recompute after any edit before merge, and update this line)
- ClawHub dry-run fingerprint: recorded by the operator from the dry-run in step 4, and compared with the real publish
- Live version before this update: `2.6.0`

## Before publication

1. Merge the reviewed source PR. Publish this skill only after `@axonflow/openclaw` 2.13.0 is live on ClawHub and npm with a PASS verdict: the skill pins that version.
2. Check out the exact merged `main` commit and set `MERGED_SHA` to its full 40-character SHA.
3. Re-run the SHA-256 check and require the value above.
4. Run the dry-run command below. Require `"status":"would-publish"`, version `2.7.0` and `fileCount: 1`, and record the fingerprint.

```bash
shasum -a 256 clawhub/2.7.0/SKILL.md

clawhub skill publish clawhub/2.7.0 \
  --owner axonflow \
  --slug governance-policies \
  --name "AxonFlow Governance Policies" \
  --version 2.7.0 \
  --changelog 'Show the four Hosted plans (Free, Starter, Team, Scale); describe 2.13.0 behaviour before and after linking; bump plugin floor to 2.13.0.' \
  --tags candidate \
  --topics "Policies,Agent Security,Approvals,Audit,Compliance" \
  --source-repo getaxonflow/axonflow-openclaw-plugin \
  --source-commit "$MERGED_SHA" \
  --source-ref refs/heads/main \
  --source-path clawhub/2.7.0 \
  --dry-run \
  --json
```

The `candidate` tag is intentional. Do not assign `latest` during admission: the
official stored ClawHub security scan exists only after upload.

## Publish candidate manually

Publication is an explicit operator action. After reviewing the dry-run, repeat the same command without `--dry-run`.

Do not run `.github/workflows/publish.yml`, create a package tag, or publish npm/ClawHub code-plugin artifacts for this skill-only update.

## Verify the stored scan before promotion

```bash
clawhub inspect @axonflow/governance-policies --json
clawhub scan --slug governance-policies --version 2.7.0 --json
clawhub scan download governance-policies --version 2.7.0 --output /private/tmp/governance-policies-2.7.0-scan.zip
```

Require:

- the `candidate` tag points to `2.7.0` while the `latest` tag still points to the previously approved version;
- the stored skill description contains the four Hosted plans and the installed-link steps;
- the stored scan reaches a completed, clean verdict and its downloaded report is reviewed before promotion or announcement;
- no code-plugin package version or npm/ClawHub code-plugin tag changed.

If the scan is missing, incomplete, non-clean, or cannot be independently
reviewed, stop. Do not move `latest`, do not announce the candidate, and retain
the report and exact source SHA for investigation. Withdraw the non-latest
candidate version with the authenticated owner account:

```bash
clawhub delete @axonflow/governance-policies \
  --version 2.7.0 \
  --reason "Withdraw candidate: stored security scan is missing, incomplete, or non-clean" \
  --yes
```

Then require all three checks below to fail for version/tag resolution; a
withdrawn candidate must no longer be inspectable, candidate-tagged, or
installable:

```bash
! clawhub inspect @axonflow/governance-policies --version 2.7.0 --json
! clawhub inspect @axonflow/governance-policies --tag candidate --json
! clawhub --workdir /private/tmp/governance-policies-withdrawal-check \
  --dir skills install @axonflow/governance-policies --version 2.7.0
```

Also run `clawhub inspect @axonflow/governance-policies --versions --json` and
confirm that `latest` still resolves to the previously approved version. If the
targeted withdrawal fails or any check above still serves 2.7.0, put the whole
skill on a temporary safety hold as a fallback and contact ClawHub support:

```bash
clawhub hide @axonflow/governance-policies \
  --reason "Safety hold: governance-policies 2.7.0 candidate withdrawal failed" \
  --yes
```

Whole-skill hiding also affects the previously approved release, so it is a
fallback only. Never overwrite or promote a flagged candidate.

## Promote only after a clean verdict

After all requirements above pass, promote the already scanned immutable
version and verify the tag movement:

```bash
clawhub skill tag @axonflow/governance-policies 2.7.0 --tag latest --yes
clawhub inspect @axonflow/governance-policies --json
```

Require the `latest` tag to point to `2.7.0` and re-check that the stored
version and scan evidence are unchanged. Only then announce the update.

ClawHub 0.23.3 no longer supports scanning a local skill folder. Its official security scan is available only after a version is uploaded, so the pre-publication gates are the one-file dry-run, content tests, link checks, and exact checksums above.
