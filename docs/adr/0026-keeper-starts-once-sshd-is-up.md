# The Keeper starts once the host's own sshd is up

On Namespace, `create` starts the Keeper as soon as the host's own sshd is up, before it pulls the Snapshot and makes the container. The Keeper sets up its link during the pull. It waits until `create` has made the Sandbox, then reads it and answers.

Before, `create` started the Keeper only after it made the Sandbox. The Keeper's link and first read then added about 10 s to every create. The Caller waited through all of it, and it came close to the 10 s that `create` gives the Keeper to answer (#296).

If `create` fails, its cleanup stops the Keeper. If `create` is killed, the Keeper gives up when the 15 min prepare limit (ADR 0025) runs out.

## Considered options

- Hand the create's own sshd link to the Keeper: rejected. The ssh process would outlive `create`, with no owner when the Keeper fails to start, and logout (ADR 0016) would have to find it.
- Don't wait for the Keeper: rejected. The upload right after `create` would open a link of its own, so little time is saved.
