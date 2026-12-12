# Keeper-only steps do not push the Deadline themselves

Three create steps run only Keeper commands: sending the Work folder, running the Setup script, and sending Secrets. None of them wraps its work in a Deadline push of its own. The Keeper's command run already pushes the Deadline before, during and after each command (ADR 0015), so a push at the step adds nothing. On Namespace each push opens a new ssh link and starts a detached `extend-main`, so the extra pushes cost at least six link bring-ups per create.

A step that works outside the Keeper still pushes for itself. The Snapshot save goes through the Provider, so it keeps its push.

## Considered options

- Keep a push around every create step. Rejected because it hides which push keeps the Sandbox alive, and it costs links on every create for no gain.
