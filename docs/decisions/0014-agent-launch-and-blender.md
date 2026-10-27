# ADR-0014: Launching software from the agent, and the Blender add-on

- Status: accepted
- Date: 2026-10-27

## Context

M7 asks for the agent to start integrated software with project context, and for a Blender add-on that shows the task and updates in real time when someone changes it in the browser. The agent already holds a permission-filtered cache synced live (ADR-0010, ADR-0011).

## Decision

- **Launch:** `POST /launch { app, task: { type, id } }` on the agent's localhost API starts a program configured under `apps` in the agent config (`{ "blender": { "path": "...", "args": [] } }`). Only configured programs can be started; the task must be in the cache. The child gets `CUETRACK_AGENT_URL`, `CUETRACK_AGENT_TOKEN`, `CUETRACK_TASK_TYPE`, `CUETRACK_TASK_ID`, and `CUETRACK_PROJECT_ID`. Project path templates and module updates come later.
- **Live changes for integrations:** `GET /events` is a server-sent event stream of cache changes (`change { records, removed }`), so plugins follow changes without polling and without their own server connection.
- **Blender add-on** (`integrations/blender/cuetrack`): a sidebar panel that reads the task from the agent and a background thread that follows `/events` and redraws on the main thread. Its agent client (`client.py`) is standard-library Python with no `bpy`, so it is tested outside Blender: unit tests in CI, and the agent test launches it through `/launch` as a stand-in for Blender and checks that it reads the task and receives a live change.

## Consequences

- Plugins stay thin: all logic about servers, permissions, and caching lives in the agent, as the architecture intends.
- The add-on itself (the `bpy` panel) is not run in CI because Blender is not installed there; its logic is in the tested client.
