#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
if ! command -v docker >/dev/null || ! docker info >/dev/null 2>&1; then
	echo "Docker is unavailable; isolated live E2E cannot run." >&2
	exit 1
fi

mkdir -p .temp
run_dir="$(mktemp -d "$(pwd)/.temp/live-docker-XXXXXXXX")"
token="$(basename "$run_dir" | tr '[:upper:]' '[:lower:]')"
image="filego-${token}"
data_volume="${token}-data"
mount_volume="${token}-mount"
container=""
rclone_container=""
image_built=0
data_created=0
mount_created=0

cleanup() {
	set +e
	[ -z "$container" ] || docker rm -f "$container" >/dev/null 2>&1
	[ -z "$rclone_container" ] || docker rm -f "$rclone_container" >/dev/null 2>&1
	[ "$data_created" = 0 ] || docker volume rm "$data_volume" >/dev/null 2>&1
	[ "$mount_created" = 0 ] || docker volume rm "$mount_volume" >/dev/null 2>&1
	[ "$image_built" = 0 ] || docker image rm "$image" >/dev/null 2>&1
	rm -rf -- "$run_dir"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if docker image inspect "$image" >/dev/null 2>&1 || docker volume inspect "$data_volume" >/dev/null 2>&1 || docker volume inspect "$mount_volume" >/dev/null 2>&1; then
	echo "Generated Docker resource name is already in use; refusing to overwrite it." >&2
	exit 1
fi
docker build -t "$image" .
image_built=1
docker volume create "$data_volume" >/dev/null
data_created=1
docker volume create "$mount_volume" >/dev/null
mount_created=1

export FILEGO_LIVE_RCLONE=0
if docker image inspect rclone/rclone:latest >/dev/null 2>&1; then
	rclone_container="$(docker create rclone/rclone:latest)"
	docker cp "$rclone_container:/usr/local/bin/rclone" "$run_dir/rclone"
	docker rm "$rclone_container" >/dev/null
	rclone_container=""
	rclone_version="$(docker run --rm --network none rclone/rclone:latest version | head -n 1 | awk '{print $2}')"
	printf '%s\n' "$rclone_version" > "$run_dir/rclone-version"
	export FILEGO_LIVE_RCLONE=1
else
	echo "Optional rclone image not available; rclone-specific live tests will be skipped."
fi

docker run --rm --network none --user 0 --entrypoint sh \
	-v "$data_volume:/data/filego" -v "$mount_volume:/mnt" -v "$run_dir:/seed:ro" \
	"$image" -c '
		mkdir -p /data/filego /mnt
		: > /mnt/.filego-live-fixture
		if [ -f /seed/rclone ]; then
			mkdir -p /data/filego/rclone
			cp /seed/rclone /data/filego/rclone/rclone
			cp /seed/rclone-version /data/filego/rclone/version.txt
			chmod 755 /data/filego/rclone/rclone
			printf "{\"rclone\":true}\n" > /data/filego/config.json
			printf "{\"enabled\":true}\n" > /data/filego/rclone/enabled.json
		fi
		chown -R 1000:1000 /data/filego /mnt
	'

export LIVE_PASSWORD
LIVE_PASSWORD="$(node -e "process.stdout.write('Test9'+require('node:crypto').randomBytes(24).toString('hex'))")"
export OWNER_SETUP_PASSWORD="$LIVE_PASSWORD"
container="$(docker run -d --rm -p 127.0.0.1::8080 \
	-e OWNER_SETUP_PASSWORD -v "$data_volume:/data/filego" -v "$mount_volume:/mnt" "$image")"
unset OWNER_SETUP_PASSWORD

ready=0
for _ in $(seq 1 90); do
	if docker exec "$container" node -e "process.env.NODE_TLS_REJECT_UNAUTHORIZED='0';fetch('https://127.0.0.1:8080/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
		ready=1
		break
	fi
	sleep 1
done
if [ "$ready" = 0 ]; then
	echo "Isolated FileGo container did not become ready." >&2
	exit 1
fi
port="$(docker port "$container" 8080/tcp | sed -n 's/.*:\([0-9][0-9]*\)$/\1/p' | head -n 1)"
if [ -z "$port" ]; then
	echo "Could not determine the isolated container port." >&2
	exit 1
fi
export LIVE_URL="https://127.0.0.1:$port"
export FILEGO_LIVE_DIR="$run_dir"
for round in 1 2; do
	echo "Running isolated live E2E, round $round of 2."
	npx playwright test -c playwright.live.config.ts "$@"
done
