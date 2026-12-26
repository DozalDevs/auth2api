# Rules for this relay

**Until both relays leave Fly's Chicago region (`ord`): no restart, update or deploy of
`dozaldevs-codex-relay` or `dozaldevs-codex-relay-2`, by anyone, except on the overseer's word.**
Fly is closing `ord` and takes no new machines or disks there, so a machine that is
replaced may not come back.

This covers `fly deploy`, `fly machine restart` and `update`, `fly apps restart`,
`fly secrets set`, and `scripts/rotate-ci-key.sh`, which restarts the test relay.

Never run two relays with the same sign-ins: a renewed sign-in replaces the old one.
