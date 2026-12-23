FROM node:20-slim

# Dépendances système
# FIX (demande explicite) : Tor retiré — consommait de la RAM en continu sur
# un conteneur déjà à la limite (crashes "JavaScript heap out of memory"
# répétés, voir les logs Render). yt-dlp + cookies suffisent pour les
# téléchargements (voir downloads.js, qui n'a plus aucune dépendance à Tor).
RUN apt-get update && apt-get install -y \
    ffmpeg \
    wget \
    ca-certificates \
    python3 \
    python3-pip \
    python3-dev \
    build-essential \
    --no-install-recommends && \
    rm -rf /var/lib/apt/lists/*

# yt-dlp + curl_cffi (TikTok impersonation) + dépendances merge
RUN pip3 install --break-system-packages --upgrade \
    "yt-dlp[default]" \
    curl_cffi

# Configurer yt-dlp :
#  - player_client : ios + android + web_creator (bypass détection bot YouTube)
#  - js-runtimes : node (runtime JS pour les extracteurs)
#  - no-check-certificates : évite les erreurs SSL
RUN mkdir -p /root/.config/yt-dlp && \
    printf -- "--js-runtimes node\n--extractor-args youtube:player_client=ios,android\n--no-check-certificates\n" \
    > /root/.config/yt-dlp/config

WORKDIR /app

# Copier et installer les dépendances Node
COPY package*.json ./
RUN npm install

# Nettoyer les outils de build après installation
RUN apt-get update && \
    apt-get purge -y python3-dev build-essential && \
    apt-get autoremove -y && \
    rm -rf /var/lib/apt/lists/*

# Copier le reste du projet
COPY . .

# Créer les dossiers nécessaires
RUN mkdir -p /tmp/bot-downloads /app/sessions /app/data /app/data/stats /app/data/notes /app/data/banned /app/data/viewonce

EXPOSE 3000

RUN chmod +x /app/docker-entrypoint.sh

CMD ["/app/docker-entrypoint.sh"]