# lever

## Release

- Publishing is automatic: pushing the tag `vX.Y.Z` on `main` runs `.github/workflows/publish.yml`, which publishes `lever-code` through npm trusted publishing with no approval link. Ask the owner before pushing the tag, because the tag is the publish. Watch with `gh run watch <id> --exit-status`, then check `npm view lever-code@X.Y.Z version`. A run skips versions already on npm, so a failed run can be rerun.
