#!/bin/sh
# Starts the beta: the hosting service mounts its disk at /data owned by root, so give the app's folders to the
# unprivileged pilotbinder user, then run the server as that user (never as root).
set -e
mkdir -p "$PB_DATA_DIR" "$PB_BACKUP_DIR"
chown -R pilotbinder:pilotbinder "$PB_DATA_DIR" "$PB_BACKUP_DIR"
exec setpriv --reuid=pilotbinder --regid=pilotbinder --init-groups node dist/index.js
