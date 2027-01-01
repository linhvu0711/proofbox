# The Work folder is uploaded; the Sandbox never clones the repo

proofbox sends the Caller's tracked and new files (minus git-ignored ones) into the Sandbox, so no GitHub token ever enters it and uncommitted work can be checked. The proof records the commit SHA and whether the tree was dirty. After the first upload the Sandbox keeps a list of file hashes, and the Caller's machine keeps a copy. The next upload sends only changed and new files and removes deleted ones, so a check after a fix does not start from zero. An upload compares with the copy and reads the Sandbox's list only when the copy is missing or not valid. So deleting the list inside the Sandbox no longer makes the next upload send everything.

## Consequences

- The Sandbox has no `.git` folder. Repo scripts that look for one act differently, for example a postinstall script that skips its work when it finds no git checkout.
- One upload is one remote call. The Caller puts an end mark after the archive, and the Sandbox saves the new list only when the mark arrives, since a cut-off archive can look whole to `tar`. When a folder in the Sandbox was replaced by a symlink, the call drops the link and stops, and a second call sends every file under it.
