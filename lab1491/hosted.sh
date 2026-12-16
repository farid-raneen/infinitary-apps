#!/bin/sh
# usage: hosted.sh <pictures|rounds|gate> <lab dir outside the checkout> <out dir> <base commit, or none> <changed commit>
PART="$1"; D="$2"; OUT="$3"; mkdir -p "$OUT/before" "$OUT/after"
if [ "$PART" = pictures ] && [ "$4" != none ]; then
  git checkout -q -f --detach "$4"; git log --oneline -1
  "$D/one.sh" "$PWD" "$OUT/before" > "$OUT/before.log" 2>&1; echo "before exit $?"; tail -40 "$OUT/before.log"
fi
git checkout -q -f --detach "$5"; git log --oneline -1 | tee "$OUT/version.txt"
case "$PART" in
pictures)
  LAB_HERO=1 "$D/one.sh" "$PWD" "$OUT/after" > "$OUT/after.log" 2>&1; echo "after exit $?"; tail -60 "$OUT/after.log";;
rounds)
  for n in 1 2 3 4 5 6 7 8 9 10; do
    pnpm test src/main/host/windowsAccount.test.ts src/main/host/windowsFreshAuthentication.test.ts src/core/secrets/settings.cannotConfirm.test.ts src/main/view/viewTakeOver.test.ts tests/browser/secrets-crew-off-way-out.test.tsx tests/browser/secrets-windows-password-set.test.tsx > "$OUT/round-$n.log" 2>&1; echo "round $n exit $?"; grep -E "Tests |Test Files |FAIL" "$OUT/round-$n.log"
  done
  node "$D/breaks.mjs" 2>&1 | tee "$OUT/breaks.log";;
gate)
  pnpm check:changed > "$OUT/gate.log" 2>&1; echo "gate exit $?" | tee -a "$OUT/gate.log"; tail -150 "$OUT/gate.log";;
esac
