#!/bin/sh
set -eu
secret=/run/secrets/node_auth_token
hint='Building Nod from source needs a GitHub token with the read:packages scope and access to the factory-level package @factory-level/infereval-capture. Pass it as the node_auth_token build secret, for example: NODE_AUTH_TOKEN=$(gh auth token) docker compose build'
if [ ! -s "$secret" ]; then
  echo "No package token was given. $hint" >&2
  exit 1
fi
config=$(mktemp)
trap 'rm -f "$config"' EXIT
printf '%s\n' '//npm.pkg.github.com/:_authToken=${NODE_AUTH_TOKEN}' > "$config"
if ! NODE_AUTH_TOKEN=$(cat "$secret") NPM_CONFIG_USERCONFIG="$config" pnpm install --frozen-lockfile "$@"; then
  echo "Installing dependencies failed. If the error above is 401 or 403 from npm.pkg.github.com, the token was refused. $hint" >&2
  exit 1
fi
