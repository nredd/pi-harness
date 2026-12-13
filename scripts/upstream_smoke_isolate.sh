#!/usr/bin/env bash
# Run one command as a separate unprivileged user in fresh mount, network, PID and IPC
# namespaces on a disposable Linux host. The hosted upstream smoke runs its sentinel and
# then the stock runtime through this same wrapper. See "Isolated upstream extension smoke"
# in README.md for what this does and does not isolate.
set -euo pipefail

usage() {
	echo "usage: sudo upstream_smoke_isolate.sh <user> <absolute-command> [args...] (Linux, root only)" >&2
	exit 2
}

if [[ $(uname -s) != Linux || $(id -u) -ne 0 ]]; then usage; fi

if [[ ${1-} == --in-namespace ]]; then
	# Second stage, re-executed by `unshare` below as PID 1 of the new PID namespace.
	if [[ $$ -ne 1 || $# -lt 4 ]]; then usage; fi
	uid=$2
	gid=$3
	shift 3
	ip link set lo up
	# Hide the runner's home and work tree, runtime sockets, temp files and the cgroup tree,
	# which lists host PIDs outside procfs.
	for dir in /home /root /run /mnt /sys/fs/cgroup; do mount -t tmpfs -o nosuid,nodev,mode=0755 tmpfs "$dir"; done
	for dir in /tmp /var/tmp /dev/shm; do mount -t tmpfs -o nosuid,nodev,mode=1777 tmpfs "$dir"; done
	# The new IPC namespace does not replace an inherited mqueue mount; mount this namespace's own.
	if [[ -d /dev/mqueue ]]; then mount -t mqueue -o nosuid,nodev,noexec mqueue /dev/mqueue; fi
	exec setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs --inh-caps=-all --bounding-set=-all -- \
		/usr/bin/env -i PATH=/usr/bin:/bin HOME=/tmp TMPDIR=/tmp "$@"
fi

if [[ $# -lt 2 ]]; then usage; fi
user=$1
shift
uid=$(id -u -- "$user")
gid=$(id -g -- "$user")
# Never run as root or as the invoking (credential-holding) account.
if [[ $uid -eq 0 || $uid -eq ${SUDO_UID:-0} || $1 != /* ]]; then
	echo "upstream_smoke_isolate.sh: refusing user '$user' or non-absolute command" >&2
	exit 2
fi

# Leave no working directory inside a directory the second stage hides.
cd /
self=$(realpath -- "${BASH_SOURCE[0]}")
# Private propagation keeps the tmpfs overlays inside the new mount namespace. The new
# network namespace has only loopback, so host listeners, abstract Unix sockets and external
# routes are unreachable. The new PID namespace with its own procfs hides every host process
# and kills all remaining members when the command exits.
exec unshare --mount --net --pid --ipc --fork --mount-proc --propagation private -- \
	"$self" --in-namespace "$uid" "$gid" "$@"
