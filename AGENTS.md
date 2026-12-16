## CI and releases (Azure DevOps)

- CI runs on Azure DevOps (org https://dev.azure.com/truxt-ai, project Truxt, folder `\ops-dashboard`). GitHub Actions is disabled for this repo.
- PR CI: comment `/azp run` (all pipelines with a PR trigger) or `/azp run <pipeline>` on the pull request. Pull requests do not build on push; only collaborators with write access can trigger it.
- Main CI: push a tag `ci-<short-desc>` (`git tag ci-<short-desc> && git push origin ci-<short-desc>`), or wait for the batched run every 4 hours (it runs only if the default branch changed).
- CLI: `az pipelines run --org https://dev.azure.com/truxt-ai --project Truxt --name <definition> --folder-path '\ops-dashboard' --branch <branch> [--parameters k=v]`; watch with `az pipelines runs show --org https://dev.azure.com/truxt-ai --project Truxt --id <id>`. Always pass `--org` (the local az default may be a different organization) and `--folder-path` (definition names such as `ci` repeat across repos).
- CI pipelines (tag and 4-hour trigger): `ci`.
- This repo has no release or deploy pipeline in Azure DevOps.
- Pools: amd64 jobs run on Microsoft-hosted `ubuntu-24.04`, arm64 jobs on the self-hosted pool `truxt-ai-arm64-mdp`. Do not change `pool:` lines without asking.
- Etiquette: queue at most one run at a time per pipeline, never cancel other people's runs, and never queue a production deploy or publish without the owner's go.
