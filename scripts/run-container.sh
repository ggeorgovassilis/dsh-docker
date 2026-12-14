#!/usr/bin/env bash
# Shared launcher for the base and tool-enabled runtime profiles.

# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
load_env

profile=${1:-tools}
shift || true

case "$profile" in
  base)
    selected_image=$(image)
    selected_name=$BASE_CONTAINER_NAME
    ;;
  tools)
    selected_image=$(tools_image)
    selected_name=$CONTAINER_NAME
    ;;
  *)
    die "unknown profile: $profile (expected base or tools)"
    ;;
esac

case "$BIND_ADDRESS" in
  127.* | localhost | ::1) ;;
  *) [ "${ALLOW_UNAUTHENTICATED_EXPOSURE:-0}" = 1 ] \
       || die "BIND_ADDRESS=$BIND_ADDRESS exposes an unauthenticated API; set ALLOW_UNAUTHENTICATED_EXPOSURE=1 to allow it" ;;
esac

docker image inspect "$selected_image" >/dev/null 2>&1 || "$(dirname "$0")/build.sh"
docker volume inspect "$DSH_HOME_VOLUME" >/dev/null 2>&1 \
  || docker volume create "$DSH_HOME_VOLUME" >/dev/null

if [ "${1:-}" = "-d" ]; then
  mode=(--detach --restart unless-stopped)
else
  mode=(--rm)
fi

mounts=(
  --volume "$DSH_HOME_VOLUME:/home/node/.dsh"
  --volume "$WORKSPACE_HOST:$WORKSPACE"
  --volume "/llm:/llm:ro"
)

# Mount your projects at the same absolute path inside the container, so a
# path DSH records (a workspace, a session cwd) is valid on the host too.
if [ -n "$PROJECTS_PATH" ]; then
  mounts+=(--volume "$PROJECTS_PATH:$PROJECTS_PATH")
fi

runtime_env=$(runtime_env_file)
cleanup_files=("$runtime_env")
extra_args=()

if [ "$profile" = tools ]; then
  ensure_tools_volume "$selected_image"
  mounts+=(--volume "$TOOLS_HOME_VOLUME:/home/node/.tools")

  # Tool state is deliberately separate from DSH state. These are non-secret
  # paths; no credential ever enters the long-running container environment.
  {
    printf '%s\n' 'GH_CONFIG_DIR=/home/node/.tools/gh'
    printf '%s\n' 'GIT_CONFIG_GLOBAL=/home/node/.tools/gitconfig'
    printf '%s\n' 'DOCKER_CONFIG=/home/node/.tools/docker'
  } >>"$runtime_env"

  if [ -n "$DOCKER_SOCKET" ] && [ -S "$DOCKER_SOCKET" ]; then
    docker_gid=$(stat -c '%g' "$DOCKER_SOCKET")
    mounts+=(--volume "$DOCKER_SOCKET:/var/run/docker.sock")
    extra_args+=(--group-add "$docker_gid")
  else
    warn "Docker socket not found at ${DOCKER_SOCKET:-<unset>}; continuing without Docker CLI access"
  fi
fi

cleanup() {
  rm -f "${cleanup_files[@]}"
}
trap cleanup EXIT

# 0.0.0.0 is not a browsable address; show one the host actually has.
host="$BIND_ADDRESS"
if [ "$host" = 0.0.0.0 ]; then
  host="$(hostname -I 2>/dev/null | awk '{print $1}')"
  host="${host:-127.0.0.1}"
fi
case "$host" in
  *:*) host="[$host]" ;;
esac

# The web UI authenticates per authority: the browser's Host and Origin must
# agree and the authority has to be one `dsh web` accepts. The proxy forwards
# them unchanged, so name every address the UI is opened at. Port-less entries
# accept any port; add your DNS name or another interface address to
# WEB_TRUSTED_HOSTS in .env if you reach the UI that way.
web_public_url="${WEB_PUBLIC_URL:-http://${host}:${WEB_PORT}/}"
web_trusted_hosts="${WEB_TRUSTED_HOSTS:-localhost 127.0.0.1 ${host}}"

extra_args+=(--env "WEB_PUBLIC_URL=$web_public_url" --env "WEB_TRUSTED_HOSTS=$web_trusted_hosts")

# Replace a container left behind by a previous run of the same profile.
docker rm --force "$selected_name" >/dev/null 2>&1 || true

docker run "${mode[@]}" --name "$selected_name" -d \
  --read-only --tmpfs '/tmp:rw,noexec,nosuid,nodev,size=256m' \
  --cap-drop ALL --security-opt 'no-new-privileges:true' \
  --pids-limit 512 --user 1000:1000 --stop-timeout 30 \
  --memory "$MEMORY_LIMIT" --cpus "$CPU_LIMIT" \
  --publish "${BIND_ADDRESS}:${HTTP_PORT}:3080" \
  --publish "${BIND_ADDRESS}:${WEB_PORT}:8080" \
  --env-file "$runtime_env" "${extra_args[@]}" "${mounts[@]}" \
  -v ./ssh/dsh_agent_ed25519:/home/node/.tools/ssh/dsh_agent_ed25519:ro \
  --dns 192.168.188.1 --dns 192.168.1.1 --dns 100.100.100.100 --dns-search fritz.box \
  "$selected_image"

echo
echo "Profile: $profile ($selected_image)"
echo "API:     http://${host}:${HTTP_PORT}  (no authentication)"
echo "Web UI:  ${web_public_url}   (launch token in 'docker logs $selected_name')"
if [ -n "$PROJECTS_PATH" ]; then
  echo "Projects: $PROJECTS_PATH (same path inside the container)"
fi
echo "Logs: docker logs $selected_name"
