cd backend && npm run build && BACKEND_DEBUG=1 &&  npm run start:embedded

cd web && npm run dev

for ide plugin - npm run dev

KRONYX_IDE_CLI_ARGS="--extensionDevelopmentPath=$PWD --user-data-dir=$PWD/.devhost/user-data --extensions-dir=$PWD/.devhost/extensions" \
  node scripts/eval-ide-matrix.mjs --scenario=threadestimator-csv-input --matrix=csv-focus-r1 --cells=nvidia/nemotron-3.5-lightning:l0-supervised --token-ceiling=1000000

## Working folders on another drive

`KRONYX_EVAL_WORKSPACE` in `.env.eval` names the folder where evals and tests work (`scripts/workspace.mjs`). Without it they use the system's temp folder. When the drive is not connected they stop and say so.

A drive formatted as exFAT needs a disk image in that folder, made once. It is mounted when needed and takes only the space it uses, up to the size given:

```bash
hdiutil create -size 200g -type SPARSEBUNDLE -fs APFS -volname Kronyx "<folder>/kronyx.sparsebundle"
hdiutil detach /Volumes/Kronyx     # before unplugging the drive
```
