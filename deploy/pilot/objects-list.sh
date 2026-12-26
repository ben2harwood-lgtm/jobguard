# PH-6 (review B7): the object store's half of the restore check list. Run inside the objects image, with MinIO
# stopped, by backup.sh (at backup time) and by runbook section 7 (on the restored volume, before MinIO starts):
#   docker compose ... run --rm --no-deps -T --entrypoint sh objects -s < deploy/pilot/objects-list.sh
# One line per stored file (every object version and MinIO's metadata): its sha256 and path. No file contents.
cd /bitnami/minio/data && find . -type f -exec sha256sum {} + | LC_ALL=C sort -k2 | sed 's/^/object /'
