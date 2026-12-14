#!/usr/bin/env bash
# Build both the base DSH image and the tool-enabled extension.
# Needs Docker with buildx; no host Node.js.

# shellcheck disable=SC1091
source "$(dirname "$0")/lib.sh"
load_env

version=$(dsh_version)
base_image=$(image)
tools_image=$(tools_image)
revision=$(git rev-parse --short HEAD 2>/dev/null || echo unknown)
image_version=${IMAGE_VERSION:-$version}
fingerprint_label=io.example.dsh.build-fingerprint

[ -f package-lock.json ] || die "package-lock.json is missing"

image_fingerprint() {
  local image_id=$1
  shift
  {
    printf '%s\n' "$version" "$image_version" "$revision"
    [ -z "$image_id" ] || printf 'base:%s\n' "$image_id"
    sha256sum "$@"
    find bridge -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum
  } | sha256sum | cut -d' ' -f1
}

image_fingerprint_label() {
  docker image inspect --format "{{ index .Config.Labels \"$fingerprint_label\" }}" "$1" 2>/dev/null || true
}

base_fingerprint=$(image_fingerprint "" Dockerfile package.json package-lock.json)
if [ "$(image_fingerprint_label "$base_image")" = "$base_fingerprint" ]; then
  echo "using existing $base_image (build inputs unchanged)"
else
  docker buildx build --load \
    --build-arg "DSH_VERSION=$version" \
    --build-arg "IMAGE_VERSION=$image_version" \
    --build-arg "IMAGE_REVISION=$revision" \
    --label "$fingerprint_label=$base_fingerprint" \
    --tag "$base_image" .
fi

# The tools image is derived from the base image, not an independent DSH build.
base_id=$(docker image inspect --format '{{.Id}}' "$base_image")
tools_fingerprint=$(image_fingerprint "$base_id" Dockerfile.tools)
if [ "$(image_fingerprint_label "$tools_image")" = "$tools_fingerprint" ]; then
  echo "using existing $tools_image (build inputs unchanged)"
else
  docker buildx build --load \
    --build-arg "BASE_IMAGE=$base_image" \
    --build-arg "IMAGE_VERSION=$image_version" \
    --build-arg "IMAGE_REVISION=$revision" \
    --label "$fingerprint_label=$tools_fingerprint" \
    --tag "$tools_image" \
    -f Dockerfile.tools .
fi

for built in "$base_image" "$tools_image"; do
  [ "$(docker run --rm --entrypoint /app/node_modules/.bin/dsh "$built" --version)" = "$version" ] \
    || die "$built does not run dsh $version"
done

echo "built $base_image with dsh $version (base)"
echo "built $tools_image with dsh $version (tools)"
