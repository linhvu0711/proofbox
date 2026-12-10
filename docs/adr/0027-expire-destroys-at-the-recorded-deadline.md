# Expire destroys at the recorded Deadline, not the host's

On Namespace, the host's own Deadline runs ahead of the Sandbox's. The gateway counts every ssh session as use and pushes the host's Deadline minutes later. So `expire-main` destroys the host at the Sandbox Deadline that proofbox recorded, not at the host's.

`extend` can only push a Deadline later, never earlier, so proofbox has no way to shorten a host's life except to destroy it. Right before it destroys, `expire-main` reads the recorded Deadline file again, in case a command pushed it while the process was waking.
