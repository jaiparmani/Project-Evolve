#!/bin/bash
set -e

DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DIR"

echo "=== Project Evolve — Starting ==="

# Run migration
echo "→ Running database migration..."
npx tsx src/db/migrate.ts

# Install evolving-app dependencies
if [ -f evolving-app/package.json ]; then
  echo "→ Installing evolving-app dependencies..."
  (cd evolving-app && npm install --ignore-scripts 2>&1 || true)
fi

# Start the control room. It runs the scheduler itself (disabled until you
# enable it in the dashboard); a separate worker process is not needed.
echo "→ Starting Control Room on port ${PORT:-3000}..."
exec npx tsx src/web/server.ts
