# PH-6 (review B7): the object store's half of the restore check list. Run inside the objects image, with MinIO
# stopped, by backup.sh (at backup time) and by deploy/pilot/restore-verify.sh (on the restored volume, before MinIO
# starts):
#   docker compose ... run --rm --no-deps -T --entrypoint sh objects -s < deploy/pilot/objects-list.sh
# One line per stored file (every object version and MinIO's metadata): its sha256 and path. No file contents.
# Review Q4 B7.11b: every step's exit status counts (no pipeline hides a failed find or sha256sum), the listing must
# hold MinIO's own metadata (an empty or wrong volume fails), and the last line is a count the callers check.
set -eu
cd /bitnami/minio/data
find . -type f -exec sha256sum {} + > /tmp/objects-sums
grep -q ' \./\.minio\.sys/' /tmp/objects-sums
LC_ALL=C sort -k2 /tmp/objects-sums > /tmp/objects-sorted
sed 's/^/object /' /tmp/objects-sorted
echo "objects-total $(wc -l < /tmp/objects-sorted)"
