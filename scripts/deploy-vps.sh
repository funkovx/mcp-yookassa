#!/usr/bin/env bash
set -euo pipefail

version="${1:?Use: deploy-vps.sh COMMIT [ARCHIVE]}"
[[ "$version" =~ ^[0-9a-f]{7,40}$ ]] || exit 2
root=/opt/mcp-yookassa-live
release="$root/releases/$version"
mkdir -p "$release"

if [[ -n "${2:-}" ]]; then
    tar -xzf "$2" --strip-components=1 -C "$release"
else
    read -rs -p "GitHub archive URL: " archive
    printf '\n'
    [[ "$archive" == https://codeload.github.com/funkovx/mcp-yookassa/* ]] || exit 2
    curl -fsS --max-time 60 "$archive" -o "$release/archive.tgz"
    tar -xzf "$release/archive.tgz" --strip-components=1 -C "$release"
fi

image="red-demo:$version"
docker build -t "$image" "$release"
pin=()
if [[ -n "${RED_MCP_IPV4:-}" ]]; then
    pin+=(--add-host "mcp.yookassa.ru:$RED_MCP_IPV4")
fi
old="$(docker inspect -f '{{.Id}}' red-demo)"
backup="red-demo-prev-${old:0:12}"
docker stop red-demo
docker rename red-demo "$backup"
if docker run -d --name red-demo --restart unless-stopped --network red-demo-edge \
    "${pin[@]}" --env-file "$root/.env.live" -p 127.0.0.1:18000:8000 \
    -v red-demo-data:/data "$image"; then
    for attempt in 1 2 3 4 5; do
        if curl -fsS --max-time 3 http://127.0.0.1:18000/shop >/dev/null 2>&1; then
            install -m 700 "$release/scripts/deploy-vps.sh" "$root/deploy.sh"
            printf 'Published %s\n' "$version"
            exit 0
        fi
        sleep 1
    done
fi

docker rm -f red-demo || true
docker rename "$backup" red-demo
docker start red-demo
exit 1
