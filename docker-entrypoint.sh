#!/usr/bin/env bash
set -euo pipefail

# FIX (demande explicite) : Tor retiré du démarrage — consommait de la RAM en
# continu sur un conteneur déjà à la limite (voir les crashes OOM répétés
# dans les logs Render). yt-dlp (+ cookies si besoin) suffit, voir downloads.js.

exec node src/index.js