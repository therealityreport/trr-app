# TRR-APP INSTRUCTIONS

Inherit `../AGENTS.md`; it is authoritative for shared workspace policy, including the managed Project knowledge link.

## Scope
- App-only instructions for this directory (`TRR-APP`).

## Cross-Boundary Triggers
- When app behavior needs a new or changed API, schema, or auth contract, update the current contract under `../docs/` and coordinate backend-first implementation in the same session.

## Non-Negotiable Rules
- Keep user-facing behavior, API assumptions, and admin surfaces aligned with shared contracts.
- Validate user-facing runtime assumptions against code, tests, browser state, or current runtime state.
- Use the root Portless URLs for operator and browser workflows.

## Validation
- Run the smallest relevant app checks. Use `make -C .. app-validate-quick` when this repository is nested in the TRR workspace. In a standalone app checkout, use `pnpm web:validate:quick`.
- A full build, including `pnpm web:build`, requires explicit approval in the current chat. In the TRR workspace, follow the Build Safety section in the parent workspace's `.codex/rules/trr-project.md`.
- Include browser validation when routing, authentication, or user-visible behavior changes.
