#!/bin/sh
# usage: shoot.sh <project root> <out dir>
set -e
D="$(cd "$(dirname "$0")" && pwd)"
cd "$1"
cp "$D/lab1491Harness.ts" "$D/lab1491.spec.ts" tests/e2e/
trap 'rm -f tests/e2e/lab1491Harness.ts tests/e2e/lab1491.spec.ts' EXIT
[ -n "$LAB_SKIP_BUILD" ] || pnpm build
LAB_OUT="$2" node_modules/.bin/playwright test tests/e2e/lab1491.spec.ts --no-deps --reporter=line --output="$2/pw"
