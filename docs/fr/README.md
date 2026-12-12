# Colabridge — documentation en français

> L'anglais fait foi. En cas de divergence, la page anglaise prévaut.

Passerelle MCP auto-hébergée pour Google Colab : un point d'entrée stable, de
vrais GPU, des kernels persistants et OAuth Google géré pour vous. Compatible
avec Mistral, Claude, Cursor, VS Code et tout client MCP HTTP.

## Commencer

| Objectif | Page |
| --- | --- |
| De zéro au premier appel GPU | [Tutoriel (anglais)](../tutorial-zero-to-gpu.md) |
| Domaine + HTTPS | [Déploiement domaine (anglais)](../deploy-domain.md) |
| IP publique sans DNS | [IP publique (anglais)](../deploy-public-ip.md) |
| IP privée / LAN / VPN | [IP privée (anglais)](../deploy-private-ip.md) |
| Localhost uniquement | [Local (anglais)](../deploy-local.md) |
| Docker Compose | [Docker (anglais)](../deploy-docker.md) |
| Aucun port ouvert | [Cloudflare Tunnel (anglais)](../deploy-cloudflare-tunnel.md) |
| Google Cloud et OAuth | [Configuration Google (anglais)](../google-cloud-setup.md) |

## Référence

| Page | Contenu |
| --- | --- |
| [Configuration (anglais)](../configuration.md) | Toutes les variables d'environnement |
| [Outils (anglais)](../tools.md) | Les 15 outils MCP |
| [Clients (anglais)](../mistral-connector.md) | Mistral, Claude, Cursor, VS Code |
| [API HTTP (anglais)](../http-api.md) | Points d'entrée, codes, santé |
| [Dépannage (anglais)](../troubleshooting.md) | Symptôme → cause → correctif |

## Démarrage rapide

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init -- --url https://colab.example.com
```

Ajoutez `GOOGLE_CLIENT_ID` et `GOOGLE_CLIENT_SECRET`, placez TLS devant, puis :

```bash
npm start
npm run google:authorize
npm run healthcheck
npm run smoke
```

Sans URL HTTPS publique (IP privée, NAT, laboratoire) : créez un client OAuth
de type **Desktop** et lancez `npm run google:token` sur une machine avec
navigateur. Copiez `GOOGLE_REFRESH_TOKEN` dans l'environnement du serveur.

## Points clés

- **Entrée :** jeton Bearer statique pour le client MCP.
- **Sortie :** OAuth Google, refresh token chiffré (AES-256-GCM).
- **GPU :** réutilise les runtimes, préfère le GPU, jamais de repli CPU muet.
- **Exécutions longues :** `status=running` + `execution_id`, puis
  `colab_reattach_execution`.
- **Fichiers :** proxy officiel, découpage, reprise `Range`, SHA-256.

## Sécurité

Comparaison de jetons à temps constant, `/admin` limité au loopback, listes
Host/Origin fermées par défaut, limites de taille et de débit, chemins confinés.
Voir [SECURITY.md](../../SECURITY.md).
