#!/bin/sh
# Starts the real PTR on a hosting service (docs/SEVALLA.md). The disk is mounted owned by root, so the app's
# folders are given to the unprivileged pilotbinder user, and everything then runs as that user (never as root).
set -e
mkdir -p "$PB_DATA_DIR" "$PB_BACKUP_DIR"
chown -R pilotbinder:pilotbinder "$PB_DATA_DIR" "$PB_BACKUP_DIR"
as_app() { setpriv --reuid=pilotbinder --regid=pilotbinder --init-groups "$@"; }
# The first admin, once: only while nobody is an admin yet. The link to set the password is printed to the log.
if [ -n "$PB_FIRST_ADMIN_EMAIL" ]; then
  as_app node dist/scripts/create-admin.js --email "$PB_FIRST_ADMIN_EMAIL" --name "${PB_FIRST_ADMIN_NAME:-Administrator}" --only-if-none
fi
exec setpriv --reuid=pilotbinder --regid=pilotbinder --init-groups node dist/index.js
