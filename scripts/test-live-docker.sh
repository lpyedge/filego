#!/usr/bin/env bash
set -euo pipefail
# Give Playwright and its browser workers one process group for signal cleanup.
set -m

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
label="filego.live-run=$token"
network="${token}-network"
test_pid=""
owns_resources=0

cleanup() {
	local status=$? failed=0 containers volumes images networks id pid
	trap - EXIT
	trap '' INT TERM
	set +e
	# Include a job launched just before a signal arrived, even if its PID was not captured yet.
	for pid in $(jobs -pr); do
		kill -TERM -- "-$pid" 2>/dev/null
		wait "$pid" 2>/dev/null
	done
	if (( ! owns_resources )); then
		:
	elif containers="$(docker ps -aq --filter "label=$label")" &&
		volumes="$(docker volume ls -q --filter "label=$label")" &&
		networks="$(docker network ls --format '{{.Name}}' --filter "label=$label")" &&
		images="$(docker image ls --format '{{.Repository}}:{{.Tag}}' --filter "label=$label" --filter "reference=$image:latest")"; then
		for id in $containers; do docker rm -fv "$id" >/dev/null || failed=1; done
		for id in $volumes; do docker volume rm "$id" >/dev/null || failed=1; done
		for id in $networks; do docker network rm "$id" >/dev/null || failed=1; done
		for id in $images; do docker image rm "$id" >/dev/null || failed=1; done
		if ! containers="$(docker ps -a --format '{{.Names}}' --filter "label=$label")" ||
			! volumes="$(docker volume ls -q --filter "label=$label")" ||
			! networks="$(docker network ls --format '{{.Name}}' --filter "label=$label")" ||
			! images="$(docker image ls --format '{{.Repository}}:{{.Tag}}' --filter "label=$label" --filter "reference=$image:latest")"; then
			failed=1
		elif [[ -n "$containers$volumes$images$networks" ]]; then
			printf 'Remaining Docker resources: containers=%s volumes=%s images=%s networks=%s\n' \
				"$containers" "$volumes" "$images" "$networks" >&2
			failed=1
		fi
	else
		failed=1
	fi
	rm -rf -- "$run_dir" || failed=1
	if (( failed )); then
		echo "Could not confirm complete cleanup for $label (temporary directory: $run_dir)." >&2
		(( status != 0 )) || status=1
	fi
	exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

if docker image inspect "$image" >/dev/null 2>&1 ||
	docker volume inspect "$data_volume" >/dev/null 2>&1 ||
	docker volume inspect "$mount_volume" >/dev/null 2>&1 ||
	docker network inspect "$network" >/dev/null 2>&1; then
	echo "Generated Docker resource name is already in use; refusing to overwrite it." >&2
	exit 1
fi
owns_resources=1
docker build --label "$label" -t "$image" .
docker volume create --label "$label" "$data_volume" >/dev/null
docker volume create --label "$label" "$mount_volume" >/dev/null

export FILEGO_LIVE_RCLONE=0
if docker image inspect rclone/rclone:latest >/dev/null 2>&1; then
	rclone_container="$(docker create --label "$label" rclone/rclone:latest)"
	docker cp "$rclone_container:/usr/local/bin/rclone" "$run_dir/rclone"
	docker rm -v "$rclone_container" >/dev/null
	export FILEGO_LIVE_RCLONE=1
else
	echo "Optional rclone image not available; rclone-specific live tests will be skipped."
fi

docker run --rm --label "$label" --network none --user 0 --entrypoint sh \
	-v "$data_volume:/data/filego" -v "$mount_volume:/mnt" -v "$run_dir:/seed:ro" \
	"$image" -ec '
		mkdir -p /data/filego /mnt
		: > /mnt/.filego-live-fixture
		if [ -f /seed/rclone ]; then
			mkdir -p /data/filego/rclone
			cp /seed/rclone /data/filego/rclone/rclone
			chmod 755 /data/filego/rclone/rclone
			version="$(/data/filego/rclone/rclone version)"
			printf "%s\n" "$version" | awk "NR == 1 {print \$2}" > /data/filego/rclone/version.txt
			printf "{\"rclone\":true}\n" > /data/filego/config.json
			printf "{\"enabled\":true}\n" > /data/filego/rclone/enabled.json
		fi
		chown -R 1000:1000 /data/filego /mnt
	'

export LIVE_PASSWORD
LIVE_PASSWORD="$(node -e "process.stdout.write('Test9'+require('node:crypto').randomBytes(24).toString('hex'))")"
export OWNER_SETUP_PASSWORD="$LIVE_PASSWORD"
network_args=()
unset FILEGO_LIVE_S3_ENDPOINT
if docker image inspect chrislusf/seaweedfs:latest >/dev/null 2>&1; then
	docker network create --label "$label" "$network" >/dev/null
	network_args=(--network "$network")
	docker run -d --label "$label" "${network_args[@]}" --network-alias filego-live-s3 --tmpfs /data \
		-e AWS_ACCESS_KEY_ID=filego-live -e AWS_SECRET_ACCESS_KEY=filego-live-secret \
		chrislusf/seaweedfs:latest mini -dir=/data -ip=filego-live-s3 -ip.bind=0.0.0.0 -bucket=filego-live -s3.port=8333 >/dev/null
	export FILEGO_LIVE_S3_ENDPOINT=http://filego-live-s3:8333
else
	echo "Optional SeaweedFS image not available; real S3 live test will be skipped."
fi
container="$(docker run -d --label "$label" "${network_args[@]}" -p 127.0.0.1::8080 \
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
	node node_modules/@playwright/test/cli.js test -c playwright.live.config.ts "$@" &
	test_pid=$!
	if wait "$test_pid"; then
		test_pid=""
	else
		status=$?
		test_pid=""
		exit "$status"
	fi
done
