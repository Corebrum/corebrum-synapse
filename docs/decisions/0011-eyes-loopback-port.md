# 0011. Eyes uses loopback port 8767

Date: 2026-12-01
Status: Accepted

## Context

Corebrum OS serves the Getting Started guide and Firefox homepage on `127.0.0.1:8765` through `corebrum-getting-started.service`. Synapse Eyes used the same default port. When Eyes started while that unit was down, or bound first on boot, Firefox and Super+Space Getting Started returned 404 from the Eyes HTTP server.

`synapse desktop` already listens on `127.0.0.1:8766` for Cloud screen-share signaling.

## Decision

- `@corebrum/eyes`, `synapse eyes`, and `createEyesTelepresenceBridge` default to port **8767** unless `PORT` or `EYES_PORT` overrides it.
- Port **8765** stays reserved on Corebrum desktops for Getting Started.

## Consequences

Upgraded robots should pull this Synapse change before relying on Eyes without an explicit `--port`. Operators who pinned Eyes to 8765 keep working with `--port 8765` and matching `EYES_PORT` on connect. Getting Started and Eyes can run together on a Corebrum desktop.