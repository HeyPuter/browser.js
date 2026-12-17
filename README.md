# sbxdiff

The differential oracle for scramjet: run a page in a patched Chromium and in
the sandbox, and report every divergence in what the guest can observe. See
[DESIGN.md](DESIGN.md) for what it is and how to read a result.

This branch holds **the tool and nothing else**. It is never merged into main.
Instead, `sbxdiff prepare` lays it over any commit of the scramjet repo in a
throwaway worktree. Main carries no line of sbxdiff, and sbxdiff always runs
against current main.

```
overlay/     files main does not have, copied in at the same paths
             (the differ, the harness transports and recorder, probe pages,
             the core seam module guestop.ts, sbxread.py)
hooks/       edits to files main DOES have, as patches, applied 3-way
             10-core-guestop      the guest-op seam in scramjet core
             20-controller-probe  `probePath`: run the recorder before the client
             30-harness           the runway harness: store-backed transport, viewport
chromium/    the Chromium patch set, the tag it targets, and the GN args
docs/        the investigation's notes (FINDINGS, RULES, GUEST-OPS, ...)
sbxdiff      the CLI
```

## Setup

```sh
# in your browser.js checkout
git fetch origin sbxdiff
git worktree add ../sbxdiff sbxdiff        # the tool, beside the repo
cd ../sbxdiff

./sbxdiff chromium all     # depot_tools, sync 155.0.8050.1, patch, gn gen, build (hours)
./sbxdiff prepare          # worktree of main + overlay + hooks, built  -> ./tree
./sbxdiff test             # the differ's unit tests
./sbxdiff run --page probe.html
```

Layout by default: the Chromium checkout is `../chromium` beside the tool and
the prepared tree is `./tree`. Override with `SBXDIFF_CHROMIUM`, `SBXDIFF_TREE`
and `SBXDIFF_REPO`.

## Keeping up with main

```sh
./sbxdiff doctor            # does the overlay still lay onto main, every seam wired?
./sbxdiff prepare           # re-cut the tree from current main
```

`doctor` is the check to run, or to put in CI, when main moves. It fails if a
hook no longer applies, if an overlay file collides with a file main has since
grown, or if the seams the recorder depends on are gone. One example: main
reshaping the four slot dispatchers that every interceptor installs through.

When a hook conflicts:

```sh
./sbxdiff prepare main --no-build   # stops with the conflicts marked in ./tree
# resolve them in ./tree
./sbxdiff refresh                   # regenerates overlay/ and hooks/ from ./tree
git add -A && git commit            # on this branch
```

`refresh` is also how you change sbxdiff itself. Edit in `./tree` as in any
checkout, then `refresh`: files the tree adds become overlay, files it modifies
become hooks. Lockfiles are ignored, because the install rewrites them and
sbxdiff adds no dependencies.

## What changed in the port to main

The tool comes from `r58Playz/browser.js` `feat/sbxdiff/differ`. There it
sat on 28 unmerged core-refactor commits and edited scramjet core in place.
The port keeps the measurement the same or stronger:

- **One seam instead of three.** Main installs every `Proxy`, `Trap` and
  `Intercept` member through a `Slot`, and every guest entry goes through
  `dispatchApply` / `dispatchConstruct` / `dispatchGet` / `dispatchSet`. Those
  four are the seam. The fork's hand-hook on `dom/element.ts` is subsumed,
  because element members now install through `Intercept`.
- **Names from the owner.** A slot is named after the object that owns it
  (`Element.getAttribute`, `Window.fetch`, `URL.createObjectURL`,
  `WorkerGlobalScope.fetch`), not after the call site's spelling. Main spells
  constructors `new Request`, which the differ's name map would have dropped as
  unmapped.
- **Arguments as the guest passed them.** The recorder encodes arguments at
  entry. Interceptors rewrite `args` in place (`location.assign`, `ctx.args`),
  and the fork recorded the rewritten proxy URL. That was a false leak, and it
  lost the guest's real input.
- **Per-realm recorders.** Main hooks same-origin child frames from the
  parent's bundle (`hookSubcontext`). The recorder is now resolved per realm,
  and `forRealm` gives a child its own sink, so the tracer attributes the
  child's ops to the child. The depth gate is shared, so a parent trap reaching
  into a child still counts as scramjet working. A realm nothing can record is
  counted and printed (`unrecorded=`).
- **`location` methods.** `assign`, `replace`, `reload`, `toString` and
  `valueOf` are now recorded, inside their existing `apply` traps.
- **A dead seam fails the run.** Zero guest ops on the sandbox side used to
  print a line and pass. It is now exit 2 (instrument failure) unless
  `--allow-no-guestops` is given. On an overlay this is the likeliest failure
  mode, and it would otherwise look like "no divergences".
- **Linux.** The fork was built on macOS. Binary paths are platform-aware, and
  `chromium/args.gn` is a Linux release build.
- **C++ cross-checks run.** `bodyhash`/`bodystem` tests compare the JS against
  the patched Chromium sources, found via `SBXDIFF_CHROMIUM_SRC`. They used to
  skip unless Chromium sat at one fixed path.

`overlay/.../runway/src/sbxdiff/recorder.test.ts` pins the recorder
behaviours above.
