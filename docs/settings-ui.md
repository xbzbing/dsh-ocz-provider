# Settings UI

## Objective and design contract

Provide one readable configuration workspace for OpenCode Zen, accessible from
both the plugin detail page and a dedicated DSH Settings section. Both entrances
use `configForms.get('oc2dsh')`; configuration paths, revisions and write semantics
remain unchanged.

The screen prioritizes the pool's live state and its draft master switch, then
separates Exit & routing, Usage and Advanced settings with host-style underline
navigation. Neutral surfaces, restrained borders, a compact provider mark and the
host brand accent establish hierarchy without gradients or decorative metrics.
Navigation and the page header reuse one source-to-exits icon, scaled for each
position rather than using a separate letter mark.
The default route view shows sources; scheduling and probes remain collapsible.
Usage and advanced editors stay mounted across navigation to preserve drafts.

## Implementation

- React 18 / TypeScript components and CSS Modules live in `src/client/`.
- `src/client/index.ts` owns served-namespace registration and disposal.
- `test/` uses `node:test` for navigation, form and registration contracts.
- Reuse host `SettingsForm`, switches, inputs and other controls.
- Use locale keys, semantic host theme tokens and instance-unique ARIA ids.
  Example: `<button role="tab" aria-selected={active}>{t('settingsTabRouting')}</button>`.

## Verification and boundaries

Run `pnpm verify` (build, typecheck, full test suite) and
`node scripts/smoke-dsh-compat.mjs /Users/ankh/.local/lib/node_modules/@deepseek-ai/dsh`.
With Playwright available from that installation, run
`node scripts/smoke-settings-ui.mjs /Users/ankh/.local/lib/node_modules/@deepseek-ai/dsh`.
This smoke mounts the built client with the installed Web platform, primitives,
theme styles and icon sprite, but an in-memory configuration controller and bridge
fixtures. It checks browser behavior without writing real settings or probing an
upstream exit. Screenshots and the accessibility snapshot go to `docs/local/`.
Browser checks cover 320, 768, 1024 and 1440 px, light/dark themes, keyboard
navigation, draft retention, validation reveal, read-only/loading/error states
and save/discard behavior. If the current authenticated GUI cannot load the new
artifact without deployment, report that boundary and verify the built UI in an
isolated browser harness instead of claiming the running instance changed.

Always preserve the existing Config schema and request-boundary validation.
Never change request fingerprints, routing, saved configuration, package version,
profile or installed host sources as part of the UI redesign. Installation and
host restart are separate deployment operations.

## Acceptance criteria

1. DSH Settings lists a localized OpenCode Zen section only while `oc2dsh` is served.
2. Both entrances render the same editor bound to the same controller.
3. Tab changes retain drafts; a validation error reveals its tab and group.
4. Keyboard arrows/Home/End navigate tabs; visible controls have accessible labels.
5. Narrow layouts wrap without page-level horizontal overflow; dark mode inherits
   host colors and reduced-motion mode disables decorative transitions.
6. Existing mutation, read-only, conflict, bridge-action and save semantics remain.

The context-window editor follows accepted values while pristine, retains a dirty
draft on an external change and blocks saving that conflict. Reopening the page
discards the abandoned draft. This matters when both settings entrances are open:
a current document revision alone cannot protect a stale local dictionary.
