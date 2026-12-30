cd backend && npm run build && BACKEND_DEBUG=1 &&  npm run start:embedded

cd web && npm run dev

for ide plugin - npm run dev

KRONYX_IDE_CLI_ARGS="--extensionDevelopmentPath=$PWD --user-data-dir=$PWD/.devhost/user-data --extensions-dir=$PWD/.devhost/extensions" \
  node scripts/eval-ide-matrix.mjs --scenario=threadestimator-csv-input --matrix=csv-focus-r1 --cells=nvidia/nemotron-3.5-lightning:l0-supervised --token-ceiling=1000000
